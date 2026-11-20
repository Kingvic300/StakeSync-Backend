import { AppError } from '../../common/errors.js';

export type SocialNetwork = 'x' | 'linkedin' | 'instagram';

const RULES: Record<SocialNetwork, { hosts: RegExp; path: RegExp; valid: RegExp; label: string; hint: string }> = {
  x: {
    hosts: /^(www\.|mobile\.)?(x|twitter)\.com$/i,
    path: /^\/([^/?#]+)/,
    valid: /^[A-Za-z0-9_]{1,15}$/,
    label: 'X',
    hint: 'up to 15 letters, numbers or underscores',
  },
  linkedin: {
    hosts: /^([a-z]{2,3}\.)?(www\.)?linkedin\.com$/i,
    path: /^\/in\/([^/?#]+)/,
    valid: /^[\p{L}\p{N}_-]{3,100}$/u,
    label: 'LinkedIn',
    hint: 'the part after linkedin.com/in/',
  },
  instagram: {
    hosts: /^(www\.)?instagram\.com$/i,
    path: /^\/([^/?#]+)/,
    valid: /^[A-Za-z0-9._]{1,30}$/,
    label: 'Instagram',
    hint: 'up to 30 letters, numbers, dots or underscores',
  },
};

/**
 * Turns what someone typed (a handle, @handle or profile link) into the bare handle.
 * Empty input clears the handle (null). Anything that isn't a valid handle is refused.
 */
export function socialHandle(network: SocialNetwork, input: string): string | null {
  const rule = RULES[network];
  let v = input.trim();
  if (!v) return null;
  const link = /^(https?:\/\/)?([^/\s]+\.[a-z]{2,})(\/.*)?$/i.exec(v);
  if (link && rule.hosts.test(link[2])) {
    const m = rule.path.exec(link[3] ?? '');
    v = m ? decodeURIComponentSafe(m[1]) : '';
  }
  v = v.replace(/^@/, '');
  if (!rule.valid.test(v)) throw new AppError('invalid_social_handle', `That ${rule.label} handle doesn't look right: use ${rule.hint}.`);
  return v;
}

function decodeURIComponentSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
