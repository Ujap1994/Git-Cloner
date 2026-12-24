const fs = require('./physical-fs.cjs').promises;
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('./store.cjs');
const { safeDirectory, checkSpace } = require('./destinations.cjs');
const { hashFile } = require('./integrity.cjs');
const { repositoryParts, providerKey } = require('./provider-spec.cjs');
const { selectProgram } = require('./program-select.cjs');
const { RestoreBrowser } = require('./selective-restore.cjs');
const { RELEASE_OWNER } = require('./release-layout.cjs');
const { preparePrograms, inspectPrograms, verifySignature } = require('./program-content.cjs');
const { acquireLease } = require('./lease.cjs');
const { validateInstallation } = require('./program-options.cjs');
const runFile = promisify(execFile),
  MARKER = '.git-cloner-program.json';
// Installer tools never need input; a closed stdin makes interactive prompts fail at once instead of waiting for the timeout.
function execute(file, args, options) {
  const pending = runFile(file, args, options);
  pending.child?.stdin?.end();
  return pending;
}
async function owned(directory, identity) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Ein fremder Programmordner bleibt erhalten.');
  const file = path.join(directory, MARKER),
    info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unbekannte Programmzuordnung.');
  const marker = await readJson(file);
  if (
    marker.format !== 'git-cloner-program' ||
    marker.identity !== identity ||
    !Array.isArray(marker.files) ||
    marker.files.some(name => typeof name !== 'string' || path.basename(name) !== name || /[\\/\0]/.test(name))
  )
    throw new Error('Eine fremde Installation wird nicht ersetzt.');
  // Finder writes .DS_Store when the program folder is opened; it must not block later updates.
  if (
    (await fs.readdir(directory)).some(name => name !== MARKER && name !== '.DS_Store' && !marker.files.includes(name))
  )
    throw new Error('Zusätzliche Dateien im Programmordner bleiben erhalten. Bitte getrennt ablegen.');
  for (const name of marker.files) {
    const entry = await fs.lstat(path.join(directory, name));
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
      throw new Error('Ein fremder Programmpfad bleibt erhalten.');
  }
  return marker;
}
// A version moved out of the program folder no longer holds back any release.
function released(marker) {
  const copy = { ...marker };
  delete copy.heldTag;
  return copy;
}
async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}
class ProgramInstaller {
  constructor({ platform = process.platform, arch = process.arch, run = execute } = {}) {
    Object.assign(this, { platform, arch, run });
  }
  // macOS lists the running executables; Windows refuses write access to a running program file. Linux keeps a running
  // AppImage usable when it is replaced, so it never has to wait. On macOS a background process from the bundle does not
  // hold back an update either: AI apps, for example, keep a program's MCP server open long after its window was closed.
  // The bundle is replaced by renaming, so such a process keeps its files and uses the new version at its next start.
  async isRunning(target, current) {
    const programs = current.programs || [{ executable: current.executable }];
    if (this.platform === 'win32') {
      for (const item of programs) {
        const handle = await fs.open(path.join(target, item.executable), 'r+').catch(error => {
          if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return null;
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (handle === null) return true;
        await handle?.close();
      }
      return false;
    }
    if (this.platform !== 'darwin') return false;
    const { stdout } = await this.run('/bin/ps', ['-U', String(process.getuid()), '-o', 'pid=,command='], {
      timeout: 10000,
      maxBuffer: 4 * 1048576
    });
    const prefixes = programs.map(item => path.join(target, item.executable, 'Contents', 'MacOS') + path.sep);
    const pids = stdout
      .split('\n')
      .map(line => /^\s*(\d+)\s+(.*)$/.exec(line))
      .filter(match => match && prefixes.some(prefix => match[2].startsWith(prefix)))
      .map(match => match[1]);
    return pids.length > 0 && (await this.hasInterface(pids));
  }
  // macOS registers every program with a window, Dock or menu bar icon as an application. Without a usable list the
  // processes count as the open program.
  async hasInterface(pids) {
    const { stdout } = await this.run('/usr/bin/lsappinfo', ['list'], {
      timeout: 10000,
      maxBuffer: 4 * 1048576
    }).catch(() => ({ stdout: '' }));
    // Newer macOS versions print further fields, such as a token, between the process ID and the type on the same line.
    const applications = [...stdout.matchAll(/\bpid = (\d+)\b[^\n]*?\btype="([^"]*)"/g)];
    if (!applications.length) return true;
    return applications.some(([, pid, type]) => type !== 'BackgroundOnly' && pids.includes(pid));
  }
  async ensureNotRunning(target, current) {
    if (!(await this.isRunning(target, current))) return;
    const error = new Error('Das Programm läuft noch. Es wird installiert, sobald es beendet ist.');
    error.code = 'PROGRAM_RUNNING';
    throw error;
  }
  // Paths of one installed repository: the program folder, a crash-safe swap folder and the kept previous version.
  async locate(source, record, { create = true } = {}) {
    const root = await fs.realpath(source.installation.destination),
      parts = repositoryParts(source, record.fullName),
      name = parts.pop();
    const namespace =
      source.provider && source.provider !== 'github'
        ? [source.provider, createHash('sha256').update(source.server).digest('hex').slice(0, 12)]
        : [];
    const parent = await safeDirectory(root, [...namespace, ...parts], create);
    return {
      root,
      name,
      parent,
      identity: `${providerKey(source)}:${record.fullName.toLowerCase()}`,
      target: path.join(parent, name),
      previous: path.join(parent, `.${name}.gc-install-previous`),
      rollback: path.join(parent, `.${name}.gc-previous-version`)
    };
  }
  async previousTag(rollback, identity) {
    if (!(await exists(rollback))) return null;
    return (await owned(rollback, identity)).tag ?? null;
  }
  // Swaps the installed program with the kept previous version. The replaced version stays as the new previous version
  // and its tag is held, so automatic updates skip exactly that release until a newer one appears.
  async rollback({ source, record }) {
    if (!source.installation?.enabled) throw new Error('Die Programminstallation ist für diese Quelle ausgeschaltet.');
    const { parent, identity, target, previous, rollback } = await this.locate(source, record, { create: false });
    const release = await acquireLease(parent);
    try {
      if (!(await exists(rollback))) throw new Error('Es ist keine vorherige Programmversion vorhanden.');
      const current = await owned(target, identity),
        kept = await owned(rollback, identity);
      if (await exists(previous)) throw new Error('Eine unterbrochene Installation muss zuerst abgeschlossen werden.');
      await this.ensureNotRunning(target, current);
      await fs.rename(target, previous);
      try {
        await fs.rename(rollback, target);
      } catch (error) {
        await fs.rename(previous, target);
        throw error;
      }
      await fs.rename(previous, rollback);
      const replaced = released(current);
      await writeJson(path.join(rollback, MARKER), replaced);
      const restored = { ...kept, heldTag: current.tag };
      await writeJson(path.join(target, MARKER), restored);
      return this.describe('rolled-back', restored, target, current.tag);
    } finally {
      await release();
    }
  }
  describe(status, marker, target, previousTag) {
    const programs = marker.programs || [
      {
        key: marker.executable,
        name: path.basename(marker.executable).replace(/\.(app|exe|AppImage)$/i, ''),
        executable: marker.executable,
        executableHash: marker.executableHash
      }
    ];
    return {
      status,
      tag: marker.tag,
      destination: target,
      executable: path.join(target, programs[0].executable),
      programs: programs.map(item => ({ ...item, executable: path.join(target, item.executable) })),
      previousTag: previousTag ?? null,
      ...(marker.heldTag ? { heldTag: marker.heldTag } : {}),
      ...(marker.installedAt ? { installedAt: marker.installedAt } : {})
    };
  }
  async prepare(asset, output) {
    return (await preparePrograms(asset, output, [], this))[0].executable;
  }
  async openRelease({ source, record, git, passphrase }) {
    if (!record.releaseInfo?.fileCount)
      throw new Error('Keine gesicherte Release-Datei für die Programminstallation vorhanden.');
    const browser = new RestoreBrowser({ git });
    try {
      const session = await browser.open({ record, passphrase, content: 'releases' }),
        opened = browser.session(session.id),
        ownerFile = path.join(opened.filesRoot, RELEASE_OWNER);
      const manifest = await readJson(
        path.join(
          require('./integrity.cjs').controlDirectory(opened.source, opened.marker.mode),
          'git-cloner-manifest.json'
        )
      );
      const ownerPath = path.relative(opened.source, ownerFile).split(path.sep).join('/');
      if ((await hashFile(ownerFile)) !== manifest.entries.find(entry => entry.path === ownerPath)?.sha256)
        throw new Error('Die Release-Dateizuordnung ist beschädigt.');
      const info = await readJson(ownerFile),
        files = (Array.isArray(info.files) ? info.files : []).map(file => ({
          ...file,
          digest: opened.entries.find(item => item.path === file.storedName)?.sha256
        }));
      const chosen = selectProgram(files, this.platform, this.arch, source.installation?.pattern || '');
      if (
        typeof chosen.storedName !== 'string' ||
        path.basename(chosen.storedName) !== chosen.storedName ||
        /[\\/\0]/.test(chosen.storedName)
      )
        throw new Error('Unsichere Release-Datei.');
      const asset = path.join(opened.filesRoot, chosen.storedName),
        entry = opened.entries.find(item => item.path === chosen.storedName),
        stat = await fs.lstat(asset);
      if (!stat.isFile() || stat.isSymbolicLink() || !entry?.sha256 || (await hashFile(asset)) !== entry.sha256)
        throw new Error('Die Programmdatei hat ihre Integritätsprüfung nicht bestanden.');
      return { browser, chosen, asset, entry, stat };
    } catch (error) {
      await browser.closeAll();
      throw error;
    }
  }
  async inspect(input) {
    const { browser, chosen, asset, entry } = await this.openRelease(input);
    try {
      return {
        asset: chosen.name,
        tag: input.record.releaseInfo.tag,
        digest: entry.sha256,
        candidates: await inspectPrograms({ ...chosen, file: asset }, this)
      };
    } finally {
      await browser.closeAll();
    }
  }
  async install({ source, record, git, passphrase, onProgress = () => {} }) {
    if (!source.installation?.enabled) return null;
    if (!record.releaseInfo?.fileCount)
      throw new Error('Keine gesicherte Release-Datei für die Programminstallation vorhanden.');
    let browser,
      stage,
      stageMarker,
      release,
      cleanupStage = false,
      cleanupMarker = false;
    try {
      onProgress({ status: 'installing', fullName: record.fullName });
      const opened = await this.openRelease({ source, record, git, passphrase });
      browser = opened.browser;
      const { chosen, asset, entry, stat } = opened,
        selection = source.installation.programs || [];
      const { root, name, parent, identity, target, previous, rollback } = await this.locate(source, record);
      for (const backup of [
        source.destination,
        ...(source.additionalDestinations ?? []).map(target => target.destination)
      ]) {
        const canonical = await fs.realpath(backup).catch(() => path.resolve(backup));
        if (root === canonical || root.startsWith(canonical + path.sep) || canonical.startsWith(root + path.sep))
          throw new Error('Programmziel und Sicherungsordner müssen auch nach Auflösen von Links getrennt liegen.');
      }
      stage = path.join(parent, `.${name}.gc-install-stage`);
      stageMarker = stage + '.json';
      release = await acquireLease(parent);
      if (await exists(previous)) {
        await owned(previous, identity);
        if (await exists(target)) {
          await owned(target, identity);
          await fs.rm(previous, { recursive: true });
        } else await fs.rename(previous, target);
      }
      if (await exists(stageMarker)) {
        const markerStat = await fs.lstat(stageMarker);
        if (!markerStat.isFile() || markerStat.isSymbolicLink())
          throw new Error('Eine fremde temporäre Programmkennung bleibt erhalten.');
        const owner = await readJson(stageMarker);
        if (owner.identity !== identity || !/^[a-f\d-]{36}$/.test(owner.id))
          throw new Error('Fremde Installationsdateien bleiben erhalten.');
        if (await exists(stage)) {
          const stat = await fs.lstat(stage);
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error('Ein fremder Installationspfad bleibt erhalten.');
          await fs.rm(stage, { recursive: true });
        }
        await fs.rm(stageMarker);
      } else if (await exists(stage)) throw new Error('Ein fremder temporärer Programmordner bleibt erhalten.');
      const current = (await exists(target)) ? await owned(target, identity) : null;
      const kept = await this.previousTag(rollback, identity);
      if (current?.heldTag && current.heldTag === record.releaseInfo.tag)
        return this.describe('held', current, target, kept);
      if (
        current?.sha256 === entry.sha256 &&
        current.tag === record.releaseInfo.tag &&
        JSON.stringify(current.selection || []) === JSON.stringify(selection)
      ) {
        const programs = current.programs || [
          {
            key: current.executable,
            name: path.basename(current.executable).replace(/\.(app|exe|AppImage)$/i, ''),
            executable: current.executable,
            executableHash: current.executableHash
          }
        ];
        let valid = programs.length > 0;
        for (const item of programs) {
          const executable = path.resolve(target, item.executable);
          if (!executable.startsWith(target + path.sep)) throw new Error('Ungültiger gespeicherter Programmpfad.');
          // Finder may later add a label or icon to the installed app; that is no reason to reinstall it on every check.
          try {
            if (this.platform === 'darwin') await verifySignature(this.run, executable, { sideband: false });
            else if (!item.executableHash || (await hashFile(executable)) !== item.executableHash) valid = false;
          } catch (_error) {
            valid = false;
          }
        }
        if (valid) return this.describe('current', current, target, kept);
      }
      if (current) await this.ensureNotRunning(target, current);
      await checkSpace(root, Math.max(stat.size * 4, 64 * 1048576), 64);
      await writeJson(stageMarker, { identity, id: randomUUID() });
      cleanupMarker = true;
      await fs.mkdir(stage, { mode: 0o700 });
      cleanupStage = true;
      const programs = await preparePrograms({ ...chosen, file: asset }, stage, selection, this);
      for (const item of programs)
        item.executableHash = this.platform === 'darwin' ? null : await hashFile(path.join(stage, item.executable));
      const executable = programs[0].executable,
        marker = {
          format: 'git-cloner-program',
          version: 2,
          identity,
          tag: record.releaseInfo.tag,
          asset: chosen.name,
          sha256: entry.sha256,
          selection,
          programs,
          executable,
          files: await fs.readdir(stage),
          executableHash: programs[0].executableHash,
          installedAt: new Date().toISOString()
        };
      await writeJson(path.join(stage, MARKER), marker);
      if (current) {
        await owned(target, identity);
        await this.ensureNotRunning(target, current);
        await fs.rename(target, previous);
      }
      try {
        await fs.rename(stage, target);
        stage = null;
      } catch (error) {
        if (current && !(await exists(target))) await fs.rename(previous, target);
        throw error;
      }
      // The replaced version stays as the only previous version, so a broken release can be rolled back.
      if (current) {
        if (await exists(rollback)) {
          await owned(rollback, identity);
          await fs.rm(rollback, { recursive: true });
        }
        const replaced = released(current);
        await writeJson(path.join(previous, MARKER), replaced);
        await fs.rename(previous, rollback);
      }
      return this.describe('installed', marker, target, current?.tag ?? kept);
    } finally {
      if (stage && cleanupStage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
      if (stageMarker && cleanupMarker) await fs.rm(stageMarker, { force: true }).catch(() => {});
      await release?.();
      await browser?.closeAll();
    }
  }
}
module.exports = { ProgramInstaller, validateInstallation, selectProgram, owned };
