"use strict";

(() => {
  const clientId = document.querySelector('meta[name="dashboard-google-client-id"]').content.trim();
  const api = document.querySelector('meta[name="juneau-api"]').content.trim();
  const statusMessage = document.getElementById("login-status");
  const signIn = document.getElementById("google-sign-in");
  const toolsPanel = document.getElementById("project-tools");
  const signOut = document.getElementById("sign-out");
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("juneau-session") : null;
  let verification;
  let signingOut = false;

  function showSignIn(message) {
    verification?.abort();
    verification = undefined;
    toolsPanel.hidden = true;
    signIn.hidden = false;
    statusMessage.textContent = message;
    window.dispatchEvent(new Event("juneau:signed-out"));
  }

  function showSession(credential) {
    statusMessage.textContent = "Signed in.";
    signIn.hidden = true;
    toolsPanel.hidden = false;
    window.dispatchEvent(new CustomEvent("juneau:authenticated", {detail: credential}));
  }

  function request(path, options = {}) {
    return fetch(api + path, {...options, credentials: "include", cache: "no-store", redirect: "error"});
  }

  async function verifySignIn({credential}) {
    verification?.abort();
    const controller = new AbortController();
    verification = controller;
    statusMessage.textContent = "Checking access…";
    try {
      const response = await request("/session", {
        method: "POST", signal: controller.signal, headers: {Authorization: `Bearer ${credential}`},
      });
      if (verification !== controller) return;
      if (response.status !== 204) {
        showSignIn([401, 403].includes(response.status) ? "This Google sign-in does not have access." :
          "Could not verify access. Try again.");
        return;
      }
      const resumed = await request("/session", {signal: controller.signal}).catch(() => null);
      if (verification !== controller) return;
      showSession(resumed?.status === 204 ? true : credential);
      signOut.focus();
      if (resumed?.status === 204) channel?.postMessage("signed-in");
    } catch {
      if (verification === controller) showSignIn("Could not reach the sign-in service. Try again.");
    } finally {
      if (verification === controller) verification = undefined;
    }
  }

  async function restoreSession() {
    if (verification || signingOut || !toolsPanel.hidden) return;
    const controller = new AbortController();
    verification = controller;
    try {
      const response = await request("/session", {signal: controller.signal});
      if (verification !== controller) return;
      if (response.status === 204) showSession(true);
      else if ([401, 403].includes(response.status)) showSignIn("Sign in with Google to open your project tools.");
      else showSignIn("Could not verify access. Try again.");
    } catch {
      if (verification === controller) showSignIn("Could not reach the sign-in service. Try again.");
    } finally {
      if (verification === controller) verification = undefined;
    }
  }

  signOut.addEventListener("click", async () => {
    if (signingOut) return;
    signingOut = true;
    signOut.disabled = true;
    verification?.abort();
    statusMessage.textContent = "Signing out…";
    try {
      const response = await request("/logout", {method: "POST"});
      if (response.status !== 204) throw new Error("Sign-out failed");
      window.google?.accounts.id.disableAutoSelect();
      showSignIn("Signed out.");
      channel?.postMessage("signed-out");
    } catch {
      statusMessage.textContent = "Could not sign out. Try again.";
    } finally {
      signingOut = false;
      signOut.disabled = false;
    }
  });

  channel?.addEventListener("message", (event) => {
    if (event.data === "signed-out") showSignIn("Signed out.");
    if (event.data === "signed-in") void restoreSession();
  });
  window.addEventListener("juneau:session-expired", () => showSignIn("Sign in to reopen your session."));
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      showSignIn("Checking access…");
      void restoreSession();
    }
  });

  if (clientId && api.startsWith("https://")) {
    void restoreSession();
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.addEventListener("load", () => {
      window.google.accounts.id.initialize({client_id: clientId, callback: verifySignIn});
      window.google.accounts.id.renderButton(signIn, {theme: "outline", size: "large"});
    });
    script.addEventListener("error", () => {
      if (toolsPanel.hidden) statusMessage.textContent = "Could not load Google sign-in. Reload to try again.";
    });
    document.head.append(script);
  }
})();
