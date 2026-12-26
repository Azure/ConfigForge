// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { access, readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

async function read(path) {
  return readFile(new URL(`../${path}`, import.meta.url), 'utf8');
}

async function exists(path) {
  try {
    await access(new URL(`../${path}`, import.meta.url));
    return true;
  } catch {
    return false;
  }
}

describe('public release metadata', () => {
  it('points packaged auto-updates at the canonical Azure repository', async () => {
    const builder = await read('apps/desktop/electron-builder.yml');
    expect(builder).toMatch(
      /publish:\s*\n\s+provider:\s+github\s*\n\s+owner:\s+Azure\s*\n\s+repo:\s+ConfigForge/m,
    );
    expect(builder).not.toContain('owner: ABMFST');
    expect(builder).not.toContain('_baselines/cis/_data');
    expect(builder).toContain('!_baselines/cis/**');

    const desktopPackage = JSON.parse(await read('apps/desktop/package.json'));
    expect(desktopPackage.homepage).toBe('https://github.com/Azure/ConfigForge');
  });

  it('points the mac author updater at Azure when that flavor config is present', async () => {
    const path = 'apps/desktop/electron-builder.author.yml';
    if (!(await exists(path))) return;

    const builder = await read(path);
    expect(builder).toMatch(
      /publish:\s*\n\s+provider:\s+github\s*\n\s+owner:\s+Azure\s*\n\s+repo:\s+ConfigForge/m,
    );
    expect(builder).not.toContain('owner: ABMFST');
    expect(builder).toContain('arch: [arm64]');
    expect(builder).not.toContain('Rosetta');
  });

  it('builds mac author artifacts from an explicit immutable tag', async () => {
    const [script, workflow] = await Promise.all([
      read('scripts/ship-mac.ps1'),
      read('.github/workflows/release-mac.yml'),
    ]);

    expect(script).toContain("[ValidatePattern('^mac-v\\d+\\.\\d+\\.\\d+-author\\.\\d+$')]");
    expect(script).toContain('[string]$Repo = "Azure/ConfigForge"');
    expect(script).toMatch(/gh workflow run "Release \(macOS author\)"[\s\S]*?--ref main/);
    expect(workflow).toMatch(
      /uses: actions\/checkout@[0-9a-f]{40}(?:\s+#\s+\S+)?\s*\r?\n\s+with:\s*\r?\n\s+ref: \$\{\{ inputs\.release_tag \}\}/m,
    );
    expect(workflow).toContain('test "$(git rev-parse HEAD)" = "$tag_commit"');
    expect(workflow).toContain('Expected exactly 5 macOS author assets');
    expect(workflow).toContain('gh release create $TAG --draft --verify-tag');
    expect(workflow).toContain('shasum -a 256 "$file"');
    expect(workflow).not.toContain('sha256sum');
    expect(workflow).not.toContain('sort -z');
    expect(workflow).not.toContain('default:');
  });

  it('pins external GitHub Actions to immutable commit SHAs', async () => {
    const workflowDirectory = new URL('../.github/workflows/', import.meta.url);
    const workflowNames = await readdir(workflowDirectory);

    for (const workflowName of workflowNames.filter((name) => /\.ya?ml$/.test(name))) {
      const workflow = await read(`.github/workflows/${workflowName}`);
      const actionReferences = [...workflow.matchAll(/^\s*-\s+uses:\s+([^\s#]+)/gm)]
        .map((match) => match[1])
        .filter((reference) => !reference.startsWith('./') && !reference.startsWith('docker://'));

      for (const reference of actionReferences) {
        expect(reference, `${workflowName}: ${reference}`).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
      }
    }
  });

  it('keeps remote lockfile tarballs on the public npm registry', async () => {
    const lockfile = JSON.parse(await read('package-lock.json'));
    const nonPublic = Object.entries(lockfile.packages)
      .filter(([, metadata]) => /^https?:/.test(metadata.resolved ?? ''))
      .filter(([, metadata]) => !metadata.resolved.startsWith('https://registry.npmjs.org/'))
      .map(([packagePath]) => packagePath);

    expect(nonPublic).toEqual([]);
  });

  it('pins a patched CycloneDX SBOM generator without vulnerable resolved copies', async () => {
    const [packageJson, lockfile] = await Promise.all([
      read('package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);
    const dependency = '@cyclonedx/cyclonedx-npm';
    const pinned = packageJson.devDependencies[dependency];
    const version = /^(\d+)\.\d+\.\d+$/.exec(pinned);
    const copies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith(`node_modules/${dependency}`));

    expect(version, pinned).not.toBeNull();
    expect(Number(version?.[1])).toBeGreaterThanOrEqual(6);
    expect(lockfile.packages[''].devDependencies[dependency]).toBe(pinned);
    expect(copies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of copies) {
      expect(metadata.version, packagePath).toBe(pinned);
      expect(metadata.dev, packagePath).toBe(true);
    }
  });

  it('pins patched brace-expansion versions in every supported major', async () => {
    const [packageJson, lockfile] = await Promise.all([
      read('package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);

    const patchedVersions = { 1: '1.1.21', 2: '2.1.7', 5: '5.0.12' };
    const copies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith('node_modules/brace-expansion'));

    for (const [major, version] of Object.entries(patchedVersions)) {
      expect(packageJson.overrides[`brace-expansion@${major}`]).toBe(version);
    }
    expect(copies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of copies) {
      const major = metadata.version.split('.')[0];
      expect(patchedVersions, packagePath).toHaveProperty(major);
      expect(metadata.version, packagePath).toBe(patchedVersions[major]);
      expect(metadata.resolved).toBe(
        `https://registry.npmjs.org/brace-expansion/-/brace-expansion-${metadata.version}.tgz`,
      );
    }
  });

  it('keeps patched security overrides aligned with the workspace manifests', async () => {
    const [packageJson, desktopPackage, lockfile] = await Promise.all([
      read('package.json').then(JSON.parse),
      read('apps/desktop/package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);
    const shellQuoteCopies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith('node_modules/shell-quote'));

    expect(packageJson.overrides['shell-quote']).toBe('1.12.0');
    expect(packageJson.overrides['undici@6']).toBe('^6.28.1');
    expect(packageJson.overrides['undici@7']).toBe('^7.29.1');
    expect(packageJson.overrides['postcss-selector-parser']).toBe('^7.1.8');
    expect(packageJson.overrides.dompurify).toBe('$dompurify');
    expect(packageJson.overrides['monaco-editor'].dompurify).toBe('$dompurify');
    expect(packageJson.overrides['vite@6']).toBe(desktopPackage.devDependencies.vite);
    expect(packageJson.devDependencies.dompurify).toBe('^3.5.0');
    expect(lockfile.packages[''].devDependencies.dompurify).toBe(
      packageJson.devDependencies.dompurify,
    );
    expect(desktopPackage.devDependencies.concurrently).toBe('^9.2.5');
    expect(lockfile.packages['apps/desktop'].devDependencies.concurrently).toBe(
      desktopPackage.devDependencies.concurrently,
    );
    expect(desktopPackage.devDependencies.sharp).toBe('0.35.5');
    expect(lockfile.packages['apps/desktop'].devDependencies.sharp).toBe(
      desktopPackage.devDependencies.sharp,
    );
    expect(shellQuoteCopies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of shellQuoteCopies) {
      expect(metadata.version, packagePath).toBe(packageJson.overrides['shell-quote']);
    }
  });

  it.each([
    ['axios', { 1: [23, 0] }],
    ['dompurify', { 3: [5, 0] }],
    ['fast-xml-parser', { 5: [12, 1] }],
    ['i18next', { 26: [3, 4] }],
    ['react-router', { 7: [18, 5] }],
    ['node-gyp', { 13: [2, 0] }],
    ['tar', { 8: [2, 1] }],
    ['cross-spawn', { 7: [1, 1] }],
    ['follow-redirects', { 1: [16, 1] }],
    ['vitest', { 4: [1, 12] }],
    ['@vitest/mocker', { 4: [1, 12] }],
    ['electron', { 42: [11, 16] }],
    ['vite', { 6: [4, 6], 7: [3, 7], 8: [3, 3] }],
    ['fast-uri', { 3: [1, 9] }],
    ['http-cache-semantics', { 4: [3, 0] }],
    ['minimatch', { 3: [1, 5], 5: [1, 9], 11: [0, 8] }],
    ['parse5', { 8: [1, 1] }],
    ['semver', { 5: [7, 3], 6: [3, 2], 7: [8, 6] }],
    ['joi', { 18: [3, 1] }],
    ['postcss-selector-parser', { 7: [1, 8] }],
    ['sharp', { 0: [35, 5] }],
    ['source-map-js', { 1: [2, 2] }],
    ['undici', { 6: [28, 1], 7: [29, 1], 8: [14, 1] }],
  ])('keeps every %s dependency above its patched security floor', async (dependency, floors) => {
    const lockfile = JSON.parse(await read('package-lock.json'));
    const copies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith(`node_modules/${dependency}`));

    expect(copies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of copies) {
      expect(metadata.version, packagePath).toMatch(/^\d+\.\d+\.\d+$/);
      const [major, minor, patch] = metadata.version.split('.').map(Number);
      expect(floors, packagePath).toHaveProperty(String(major));
      const [minimumMinor, minimumPatch] = floors[major];
      expect(
        minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch),
        `${packagePath}: ${metadata.version}`,
      ).toBe(true);
    }
  });

  it('retains optional native build packages for every supported release platform', async () => {
    const lockfile = JSON.parse(await read('package-lock.json'));
    const required = [
      '@rollup/rollup-darwin-arm64',
      '@rollup/rollup-linux-x64-gnu',
      '@rollup/rollup-win32-x64-msvc',
      '@esbuild/darwin-arm64',
      '@esbuild/linux-x64',
      '@esbuild/win32-x64',
      '@img/sharp-darwin-arm64',
      '@img/sharp-linux-x64',
      '@img/sharp-win32-x64',
    ];

    for (const dependency of required) {
      const copies = Object.entries(lockfile.packages)
        .filter(([packagePath]) => packagePath.endsWith(`node_modules/${dependency}`));
      expect(copies.length, dependency).toBeGreaterThan(0);
      for (const [packagePath, metadata] of copies) {
        expect(metadata.optional, packagePath).toBe(true);
      }
    }
  });

  it('keeps nanoid 3.x dependencies above the zero-size generator security fix', async () => {
    const [packageJson, lockfile] = await Promise.all([
      read('package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);
    const copies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith('node_modules/nanoid'));

    expect(packageJson.overrides['nanoid@3']).toBe('^3.3.18');
    expect(copies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of copies) {
      const version = /^3\.(\d+)\.(\d+)$/.exec(metadata.version);
      expect(version, `${packagePath}: ${metadata.version}`).not.toBeNull();
      const minor = Number(version?.[1]);
      const patch = Number(version?.[2]);
      expect(minor > 3 || (minor === 3 && patch >= 18), packagePath).toBe(true);
    }
  });

  it('keeps every xmldom dependency on a patched 0.8 release', async () => {
    const [packageJson, lockfile] = await Promise.all([
      read('package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);
    const copies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith('node_modules/@xmldom/xmldom'));

    expect(packageJson.overrides['@xmldom/xmldom']).toBe('^0.8.15');
    expect(copies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of copies) {
      const version = /^0\.8\.(\d+)$/.exec(metadata.version);
      expect(version, `${packagePath}: ${metadata.version}`).not.toBeNull();
      expect(Number(version?.[1]), packagePath).toBeGreaterThanOrEqual(15);
      expect(metadata.resolved).toBe(
        `https://registry.npmjs.org/@xmldom/xmldom/-/xmldom-${metadata.version}.tgz`,
      );
    }
  });

  it('uses Electron-maintained ZIP extraction instead of the vulnerable legacy package', async () => {
    const [desktopPackage, lockfile] = await Promise.all([
      read('apps/desktop/package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);
    const legacyCopies = Object.keys(lockfile.packages)
      .filter((packagePath) => packagePath.endsWith('node_modules/extract-zip'));
    const electronCopies = Object.entries(lockfile.packages)
      .filter(([packagePath]) => packagePath.endsWith('node_modules/electron'));

    expect(legacyCopies).toEqual([]);
    expect(lockfile.packages['apps/desktop'].devDependencies.electron).toBe(
      desktopPackage.devDependencies.electron,
    );
    expect(electronCopies.length).toBeGreaterThan(0);
    for (const [packagePath, metadata] of electronCopies) {
      expect(metadata.dependencies['@electron-internal/extract-zip'], packagePath).toBeDefined();
      expect(metadata.dependencies).not.toHaveProperty('extract-zip');
    }
  });

  it('publishes canonical MIT license files and workspace metadata', async () => {
    const [license, notice, rootPackage, corePackage, lockfile] = await Promise.all([
      read('LICENSE'),
      read('NOTICE'),
      read('package.json').then(JSON.parse),
      read('packages/core/package.json').then(JSON.parse),
      read('package-lock.json').then(JSON.parse),
    ]);

    expect(await exists('LICENSE.TXT')).toBe(false);
    expect(license).toMatch(/^MIT License\r?\n\r?\nCopyright \(c\) Microsoft Corporation\./);
    expect(license).not.toMatch(/^ConfigForge/);
    expect(notice).toContain('Copyright (c) Microsoft Corporation.');
    expect(notice).toContain('See LICENSE at the repo root.');
    expect(rootPackage.license).toBe('MIT');
    expect(corePackage.license).toBe('MIT');
    expect(lockfile.packages[''].license).toBe('MIT');
    expect(lockfile.packages['packages/core'].license).toBe('MIT');
  });

  it('keeps privacy disclosures consistent across ConfigForge and oscfg', async () => {
    const privacy = await read('PRIVACY.md');

    expect(privacy).toContain('ConfigForge sends no product telemetry');
    expect(privacy).toContain('contacts GitHub Releases shortly after startup');
    expect(privacy).toContain('oscfg` may display a notice');
    expect(privacy).toContain('required diagnostic data');
    expect(privacy).not.toContain('The software may collect information about you');
    expect(privacy).not.toContain('Your use of the software operates as your consent');
  });

  it('runs the public-asset guard in packaging and release paths', async () => {
    const [desktopPackage, release, macRelease, prCheck] = await Promise.all([
      read('apps/desktop/package.json').then(JSON.parse),
      read('.github/workflows/release.yml'),
      read('.github/workflows/release-mac.yml'),
      read('.github/workflows/pr-check.yml'),
    ]);

    for (const script of ['dist', 'dist:win', 'dist:linux']) {
      expect(desktopPackage.scripts[script]).toContain('npm run verify:public-assets');
      expect(desktopPackage.scripts[script].indexOf('verify:public-assets')).toBeLessThan(
        desktopPackage.scripts[script].indexOf('electron-builder'),
      );
    }
    const releaseGuard = 'node scripts/verify-public-package-assets.mjs';
    const macReleaseGuard =
      'node .release-policy/scripts/verify-public-package-assets.mjs --root .';
    expect(release.indexOf(releaseGuard)).toBeGreaterThanOrEqual(0);
    expect(release.indexOf(releaseGuard)).toBeLessThan(
      release.indexOf('- name: Build Windows installers'),
    );
    expect(macRelease.indexOf(macReleaseGuard)).toBeGreaterThanOrEqual(0);
    expect(macRelease.indexOf(macReleaseGuard)).toBeLessThan(
      macRelease.indexOf('- name: Build macOS .dmg'),
    );
    expect(prCheck).toContain('node scripts/verify-public-package-assets.mjs');
    expect(prCheck).toContain('node --test scripts/verify-public-package-assets.node-test.mjs');
  });

  it('runs PR checks automatically for both active branches', async () => {
    const workflow = await read('.github/workflows/pr-check.yml');
    expect(workflow).toMatch(/pull_request:\s*\n\s+branches: \[main, mac-author-build\]/m);
    expect(workflow).toMatch(/push:\s*\n\s+branches: \[main, mac-author-build\]/m);
    expect(workflow).toContain('workflow_dispatch:');
  });

  it('publishes ownership, support, and contribution metadata', async () => {
    const [
      codeowners,
      agents,
      contributing,
      readme,
      security,
      support,
      bugForm,
      featureForm,
      issueConfig,
      prTemplate,
    ] = await Promise.all([
      read('.github/CODEOWNERS'),
      read('AGENTS.md'),
      read('CONTRIBUTING.md'),
      read('README.md'),
      read('SECURITY.md'),
      read('SUPPORT.md'),
      read('.github/ISSUE_TEMPLATE/bug.yml'),
      read('.github/ISSUE_TEMPLATE/feature.yml'),
      read('.github/ISSUE_TEMPLATE/config.yml'),
      read('.github/pull_request_template.md'),
    ]);

    expect(codeowners).toContain('* @ABMFST');
    expect(agents).toContain('Community-maintained by [@ABMFST]');
    expect(agents).toContain('Do not cross-merge `main` and `mac-author-build`');
    expect(contributing).toContain('the current repository maintainer');
    expect(contributing).toMatch(/Do not merge the two active branches into each\s+other/);
    expect(contributing).toContain('creates immutable release tags and draft');
    expect(support).toContain('The current repository maintainer is');
    expect(readme).toContain('for ownership, active-branch, review, release, and cherry-pick guidance');
    expect(security).toContain('v0.3.104');
    expect(security).toContain('mac-v0.3.104-author.1');
    expect(security).toContain('Microsoft Security Response Center');
    expect(security).toContain('Microsoft OSConfig project');
    expect(support).toContain('best-effort basis');
    expect(support).not.toMatch(/mailto:|@microsoft\.com/i);
    expect(bugForm).toContain('name: Bug report');
    expect(featureForm).toContain('name: Feature request');
    expect(issueConfig).toContain('blank_issues_enabled: false');
    expect(issueConfig).toContain('msrc.microsoft.com/report/vulnerability/new');
    expect(prTemplate).toContain('## Security and public readiness');
    expect(prTemplate).toContain('## Flavor and release flow');
  });

  it('documents every direct runtime dependency and no removed dependency', async () => {
    const [desktopPackage, corePackage, notices] = await Promise.all([
      read('apps/desktop/package.json').then(JSON.parse),
      read('packages/core/package.json').then(JSON.parse),
      read('THIRDPARTYNOTICES.md'),
    ]);
    const direct = new Set([
      ...Object.keys(desktopPackage.dependencies ?? {}),
      ...Object.keys(corePackage.dependencies ?? {}),
    ]);
    const documented = new Set(
      [...notices.matchAll(/\|\s*\d+\s*\|\s*\*\*([^*]+)\*\*\s*\|/g)].map((match) =>
        match[1].trim().toLowerCase(),
      ),
    );

    for (const dependency of direct) {
      expect(documented, `${dependency} missing from THIRDPARTYNOTICES.md`).toContain(
        dependency.toLowerCase(),
      );
    }
    expect(documented).not.toContain('tailwind-merge');
  });
});
