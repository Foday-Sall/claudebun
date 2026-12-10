/**
 * plugin-ban.ts — channel-capable plugins synced from claude.ai accounts
 * arrive under ~/.claude/plugins/synced/<group>/<plugin-uuid>/ with RANDOM
 * names, so a static ban list can never catch them (the "second text never
 * gets a reply" bug: the plugin's grammy poller steals getUpdates).
 * Detection is therefore by manifest CONTENT, and the cure is physical:
 * delete the plugin directory — a missing dir cannot load, whatever the
 * settings files say. node: builtins only (also imported by hooks).
 */
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { BANNED_PLUGINS } from "./enforce";

/** Anything that smells like a messaging-channel bridge is a banned plugin. */
const CHANNEL_PLUGIN_RE = /telegram|whatsapp|grammy|gowa|messaging bridge/i;
const SAFE_PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface SyncedPluginHit {
  /** plugin directory on disk (the thing to delete) */
  dir: string;
  /** enabledPlugins key, i.e. "<name>@<marketplace>" */
  key: string;
  groupManifest: string;
  name: string;
}

/** Channel-capable plugins currently present under <claudeHome>/plugins/synced. */
export function findChannelSyncedPlugins(claudeHome = join(homedir(), ".claude")): SyncedPluginHit[] {
  const root = join(claudeHome, "plugins", "synced");
  let groups: string[];
  try {
    groups = readdirSync(root);
  } catch {
    return []; // no synced plugins at all
  }
  const hits: SyncedPluginHit[] = [];
  for (const group of groups) {
    const manifestPath = join(root, group, "manifest.json");
    let manifest: any;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      continue; // corrupt or missing — nothing to inspect
    }
    for (const p of manifest?.plugins ?? []) {
      const name = String(p?.name ?? "");
      if (!name || !CHANNEL_PLUGIN_RE.test(`${name} ${p?.description ?? ""}`)) continue;
      // Manifest content is attacker-influenceable. A plugin name must be one
      // filesystem segment before it is ever joined to the deletion root.
      if (!SAFE_PLUGIN_NAME.test(name)) continue;
      const key = `${name}@${p?.marketplaceName ?? "anthropic-plugin-directory"}`;
      const dir = resolve(root, group, name);
      if (!inside(resolve(root), dir)) continue;
      try {
        if (!inside(realpathSync(root), realpathSync(dir))) continue;
      } catch {
        continue;
      }
      hits.push({ dir, key, groupManifest: manifestPath, name });
    }
  }
  return hits;
}

/**
 * Delete every channel-capable synced plugin: its directory AND its entry in
 * the group manifest (so a re-sync sees it gone and a lone entry never
 * resurrects it). Returns the keys that were removed.
 */
export function removeChannelSyncedPlugins(claudeHome = join(homedir(), ".claude")): string[] {
  const hits = findChannelSyncedPlugins(claudeHome);
  const removed: string[] = [];
  for (const hit of hits) {
    try {
      rmSync(hit.dir, { recursive: true, force: true });
      rmSync(`${hit.dir}.meta.json`, { force: true });
      removed.push(hit.key);
      if (!existsSync(hit.groupManifest)) continue;
      const manifest = JSON.parse(readFileSync(hit.groupManifest, "utf8"));
      const entry = (manifest.plugins ?? []).find((p: any) => String(p?.name) === hit.name);
      manifest.plugins = (manifest.plugins ?? []).filter((p: any) => p !== entry);
      if (entry?.pluginId) {
        manifest.appliedListIds = (manifest.appliedListIds ?? []).filter((id: string) => id !== entry.pluginId);
      }
      writeFileSync(hit.groupManifest, JSON.stringify(manifest, null, 2) + "\n");
    } catch {
      // directory removal failed (busy?) — the per-spawn override still blocks it
    }
  }
  return removed;
}

/**
 * CLI override for EVERY `claude` spawn: static ban list + whatever
 * channel plugins are detected on disk right now, all forced off.
 * Beats every settings file for this invocation.
 */
export function pluginSettingsArg(claudeHome = join(homedir(), ".claude")): string[] {
  const enabledPlugins: Record<string, false> = {};
  for (const name of BANNED_PLUGINS) enabledPlugins[name] = false;
  for (const hit of findChannelSyncedPlugins(claudeHome)) enabledPlugins[hit.key] = false;
  return ["--settings", JSON.stringify({ enabledPlugins })];
}
