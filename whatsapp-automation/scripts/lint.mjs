#!/usr/bin/env node
/*
 * lint.mjs — unused imports and unused locals, across the whole service.
 *
 *   npm run lint
 *
 * The repo has no linter, and `npm run typecheck` deliberately covers only
 * src/lib, src/domain and config, so an import nobody uses anywhere else was
 * invisible: twenty had collected by 2026-11-14, one of them a whole function.
 *
 * This is the TypeScript compiler that is already installed, asked ONE
 * question. Every other diagnostic is thrown away on purpose: the worker and
 * client code is not written to pass a type check and is covered by tests
 * instead, so only the "declared but never read" family is reported.
 */
import ts from 'typescript';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UNUSED = new Set([6133, 6192, 6196, 6198]);

const base = ts.readConfigFile(join(root, 'jsconfig.json'), ts.sys.readFile).config;
const parsed = ts.parseJsonConfigFileContent(
  {
    compilerOptions: { ...base.compilerOptions, noUnusedLocals: true },
    include: ['src/**/*.mjs', 'messages/**/*.mjs', 'scripts/**/*.mjs'],
    exclude: ['**/*.test.mjs', 'node_modules'],
  },
  ts.sys,
  root,
);
const program = ts.createProgram(parsed.fileNames, parsed.options);
const found = ts
  .getPreEmitDiagnostics(program)
  .filter((d) => UNUSED.has(d.code) && d.file)
  .map((d) => {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
    return `${relative(root, d.file.fileName)}:${line + 1}:${character + 1}  ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });

if (found.length) {
  console.error(found.join('\n'));
  console.error(`\n${found.length} unused`);
  process.exit(1);
}
console.log(`lint: ${parsed.fileNames.length} files, nothing unused`);
