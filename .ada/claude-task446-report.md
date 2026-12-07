T446: PASS — signed-out visitors no longer call the server for runtime snapshots. Fix commit `2864bff` (local, not pushed). Codex T360: **GO** (no fix round).

## Fix (`src/lib/runtimeState.js`)
- `saveRuntimeSnapshot` / `loadRuntimeSnapshot`: `if (!supabase || !actorId)` means **local cache only**.
  - The `getDeviceId()` fallback and its import are removed. That fallback is what sent the upsert as `anon` → 42501 on every state change (T445).
  - The local snapshot is still written first, and read first, exactly as before.
- A signed-in actor (including an anonymous-session user, who has a uid) syncs exactly as before. The query, the upsert and the `cloudSafeSubset` allowlist are unchanged.
- No grant, policy, migration or secret change. Removing anon's unused grants stays a separate migration that needs Kenji's OK.

## Tests
- `tests/unit/runtimeState.test.js`, new block "signed-out visitors stay local (T445)":
  - a save with `null` / `undefined` / `''` makes no server call and writes the local cache;
  - a load with `null` makes no server call and reads the local cache;
  - a signed-in actor still upserts under its own id and still reads.
- **Without the fix:** the 2 signed-out tests **fail**. **With it:** 34/34.
- `npm test` 2088/2088; browser harness 21/21; lint 0 errors (10 existing warnings); build OK.

## Review
Codex T360 (`.ada/codex-task360-prompt.md`, diff-only): **GO**. It confirmed:
- the local write and read are unchanged;
- only the actorless branch skips the cloud;
- the remote query and upsert are preserved for any supplied id, including anonymous sessions;
- the allowlist and local shape are unchanged.

## Not done
No push or deploy. The 42501s in signed-out browsers continue on production and the sandbox until the next push (Kenji's OK).
