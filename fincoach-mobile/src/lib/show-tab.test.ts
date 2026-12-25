import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { showTab } from './show-tab';

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

describe('returning to a tab', () => {
  test('leaves exactly one copy of the app open', () => {
    const reset = vi.fn();
    showTab({ reset }, 'transactions');
    expect(reset).toHaveBeenCalledWith({
      index: 0, routes: [{ name: '(app)', params: { screen: 'transactions', params: undefined } }],
    });
  });

  test('opens the chosen conversation', () => {
    const reset = vi.fn();
    showTab({ reset }, 'coach', { sessionId: 'chat-1' });
    expect(reset.mock.calls[0][0].routes).toEqual([
      { name: '(app)', params: { screen: 'coach', params: { sessionId: 'chat-1' } } },
    ]);
  });

  test('no page stacks a second copy of the tabs again', () => {
    const stacking = /router\.replace\(\s*(?:'\/transactions'|'\/coach'|\{\s*pathname:\s*'\/(?:transactions|coach)')/;
    const offenders = sources(join(process.cwd(), 'src')).filter((path) => stacking.test(readFileSync(path, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
