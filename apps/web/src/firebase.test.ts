import { describe, expect, it } from 'vitest';
import { signInErrorMessage } from './firebase.js';

describe('signInErrorMessage', () => {
  it('stays quiet when the user closes the popup', () => {
    expect(signInErrorMessage({ code: 'auth/popup-closed-by-user' })).toBeNull();
    expect(signInErrorMessage({ code: 'auth/cancelled-popup-request' })).toBeNull();
  });

  it('explains Firebase console setup problems', () => {
    expect(signInErrorMessage({ code: 'auth/configuration-not-found' })).toMatch(
      /Authentication is not set up.*Get started.*Google/,
    );
    expect(signInErrorMessage({ code: 'auth/operation-not-allowed' })).toMatch(
      /Sign-in method and enable Google/,
    );
    expect(signInErrorMessage({ code: 'auth/unauthorized-domain' })).toMatch(/Authorized domains/);
  });

  it('shows the Firebase code for anything else', () => {
    expect(signInErrorMessage({ code: 'auth/internal-error' })).toBe(
      'Sign-in failed (auth/internal-error). Please try again.',
    );
    expect(signInErrorMessage(new Error('boom'))).toBe('Sign-in failed. Please try again.');
  });
});
