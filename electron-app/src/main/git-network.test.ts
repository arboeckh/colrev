import { describe, expect, it } from 'vitest';
import { networkGitArgs } from './git-network';
import { parseOwnerRepo } from './github-url';

describe('the token on git commands', () => {
  it('is scoped to github.com over HTTPS, so no other remote receives it', () => {
    const withToken = networkGitArgs('tok').filter((arg) => /authorization/i.test(arg));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]).toMatch(/^http\.https:\/\/github\.com\/\.extraheader=Authorization: Basic /);
    expect(networkGitArgs(null).join(' ')).not.toMatch(/authorization/i);
  });

  it.each([
    'https://elsewhere.test/github.com/o/r.git',
    'https://github.com.elsewhere.test/o/r.git',
    'https://elsewhere.test/?x=github.com/o/r',
    'https://github.com@elsewhere.test/o/r',
    'http://github.com/o/r.git',
    'ext::x github.com/o/r',
  ])('does not take %s for a GitHub repository', (url) => {
    expect(parseOwnerRepo(url)).toBeNull();
  });
});
