import type { FirebaseWebConfig } from './api.js';

/**
 * Google sign-in through Firebase Authentication. The SDK is loaded only when the user clicks
 * "Sign in", keeps tokens in memory only, and is signed out right after the ID token has been
 * exchanged for SyncPad's own HttpOnly session cookie.
 */
let cached: Promise<{
  auth: import('@firebase/auth').Auth;
  mod: typeof import('@firebase/auth');
}> | null = null;

function load(config: FirebaseWebConfig) {
  cached ??= (async () => {
    const [{ initializeApp }, mod] = await Promise.all([
      import('@firebase/app'),
      import('@firebase/auth'),
    ]);
    const app = initializeApp({
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
    });
    const auth = mod.initializeAuth(app, {
      persistence: mod.inMemoryPersistence,
      popupRedirectResolver: mod.browserPopupRedirectResolver,
    });
    return { auth, mod };
  })();
  return cached;
}

/** Opens the Google popup and returns a fresh Firebase ID token. */
export async function googleIdToken(config: FirebaseWebConfig): Promise<string> {
  const { auth, mod } = await load(config);
  const provider = new mod.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await mod.signInWithPopup(auth, provider);
  try {
    return await mod.getIdToken(cred.user);
  } finally {
    await mod.signOut(auth);
  }
}

/** A readable message for the usual popup errors. */
export function signInErrorMessage(err: unknown): string | null {
  const code = (err as { code?: string }).code ?? '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return null;
  if (code === 'auth/popup-blocked')
    return 'The sign-in popup was blocked. Allow popups and try again.';
  if (code === 'auth/unauthorized-domain') {
    return 'This domain is not authorized for sign-in in the Firebase console.';
  }
  return 'Sign-in failed. Please try again.';
}
