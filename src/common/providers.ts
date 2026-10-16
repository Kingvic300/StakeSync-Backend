import type { ProviderKey } from '../modules/challenges/entities/challenge.entities.js';

export const PROVIDER_LABELS: Record<ProviderKey | 'google', string> = {
  github: 'GitHub',
  solana: 'Solana',
  leetcode: 'LeetCode',
  codeforces: 'Codeforces',
  wakatime: 'WakaTime',
  duolingo: 'Duolingo',
  chesscom: 'Chess.com',
  lichess: 'Lichess',
  camera: 'Camera',
  health: 'Health',
  photo: 'Photo',
  google: 'Google',
};

export const providerFromLabel = (label: string) =>
  (Object.entries(PROVIDER_LABELS).find(([, v]) => v.toLowerCase() === label.toLowerCase())?.[0] ?? label.toLowerCase()) as ProviderKey;

/** Providers checked through a connected account (OAuth or a username proven with a profile code). */
export const ACCOUNT_PROVIDERS = ['github', 'leetcode', 'codeforces', 'wakatime', 'duolingo', 'chesscom', 'lichess'] as const;

/** Providers with no OAuth: ownership is proven by a one-time code on the public profile. */
export const PROFILE_CODE_PROVIDERS = ['leetcode', 'codeforces', 'duolingo', 'chesscom', 'lichess'] as const;
export type ProfileCodeProvider = (typeof PROFILE_CODE_PROVIDERS)[number];

export const isAccountProvider = (p: string): p is (typeof ACCOUNT_PROVIDERS)[number] => (ACCOUNT_PROVIDERS as readonly string[]).includes(p);
export const isProfileCodeProvider = (p: string): p is ProfileCodeProvider => (PROFILE_CODE_PROVIDERS as readonly string[]).includes(p);
