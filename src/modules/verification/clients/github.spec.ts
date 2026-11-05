import { describe, expect, it } from 'vitest';
import { isCodeFile, substantiveChanges } from './github.js';

describe('isCodeFile', () => {
  it('counts source files', () => {
    for (const f of ['src/main.rs', 'two-sum.py', 'leetcode/0001.cpp', 'app/page.tsx', 'Makefile', 'scripts/run.sh']) expect(isCodeFile(f)).toBe(true);
  });
  it('ignores docs, notes, data, config, media and generated output', () => {
    for (const f of ['README.md', 'notes/day1.md', 'docs/guide.rst', 'TODO', 'LICENSE', 'data.csv', 'config.yaml', 'package.json', 'logo.png', 'node_modules/x/index.js', 'dist/app.js', 'vendor/lib.go', 'app.min.js', '.gitignore']) {
      expect(isCodeFile(f)).toBe(false);
    }
  });
});

describe('substantiveChanges', () => {
  it('counts real added and removed lines', () => {
    expect(substantiveChanges('@@ -1,2 +1,3 @@\n def two_sum(nums):\n-    return []\n+    seen = {}\n+    return seen')).toBe(3);
  });
  it('ignores blank lines, comments and lone brackets', () => {
    expect(substantiveChanges('@@\n+\n+   \n+// a comment\n+# python comment\n+/* block */\n+ * more\n+}\n+);')).toBe(0);
  });
  it('treats preprocessor lines as code', () => {
    expect(substantiveChanges('@@\n+#include <vector>\n+#define N 10')).toBe(2);
  });
  it('cancels lines that only changed whitespace', () => {
    expect(substantiveChanges('@@\n-if (x) {\n-return y;\n+if (x)   {\n+    return y;')).toBe(0);
  });
});
