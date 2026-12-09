// Ties group-proxy requests to signed-in MailCraft sessions. MailCraft sends no cookies (credentials: "omit"),
// so a bearer token, not a cookie, names the session: only tokens this server issued to a live, gated session
// pass, each until it expires or the mail server refuses it.
import { createTokenIndex, sendingAllowed } from './lib.mjs';
import { tokenHash } from './groups.mjs';

// sessions: the server's Map of cookie id -> session; live(map, id): that session if still valid, else undefined.
export function createGroupAuth({ sessions, live, settings, now = Date.now }) {
  const issued = createTokenIndex();
  const byBinding = new Map();      // session.binding -> session (each session also carries its cookie id as .id)

  return {
    // A new signed-in session (after the profile gate).
    register(session) {
      byBinding.set(session.binding, session);
    },
    // Every access token handed to a session, with when it expires.
    tokenIssued(session, accessToken, expiresInSeconds) {
      if (!session.binding) return;
      issued.issue(session.binding, tokenHash(accessToken), now() + Math.max(0, expiresInSeconds) * 1000);
    },
    // For the proxy: the live session a bearer belongs to, its groups and its sending permission; or null.
    sessionForToken(hash) {
      const binding = issued.lookup(hash, now());
      const session = binding && byBinding.get(binding);
      if (!session || live(sessions, session.id) !== session) return null;
      return { key: binding, groups: session.groups ?? [], canSend: email => sendingAllowed(settings, email) };
    },
    // The mail server refused this token.
    tokenRejected(hash) {
      issued.drop(hash);
    },
    // Forget sessions that ended (signed out or expired).
    prune() {
      for (const [binding, session] of byBinding) {
        if (sessions.get(session.id) !== session) { byBinding.delete(binding); issued.forget(binding); }
      }
    },
    size() { return { sessions: byBinding.size, tokens: issued.size() }; },
  };
}
