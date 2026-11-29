# ST-LPE-RPG

Standalone SillyTavern RPG **sub-extension** for **Lapis Philosophorum Engine (LPE)**.

- **Phase 1:** typed, chat/swipe-isolated RPG store; structured
  inventory/equipment/skills; tier/level/XP/ascension progression; compact
  inspection/mutation panel.
- **Phase 2:** `src/conditions.js` — normalized buff/debuff/status/flag records
  with duration ticking, stacking, and modifier aggregation, plus a deterministic
  predicate DSL (`evaluateCondition` / `evaluateRules`).

## Boundary (what this extension does *not* do)

- Does **not** modify LPE's world/Atlas, anatomical health doll, cast/relationship/
  quest/news trackers, `<lpe_tail>` / `<lpe_receipt>` / **LPE Clerk** loop, or the
  rail/drawer/HUD layout.
- Does **not** inject or mutate prompts.
- Reads `window.__lpeApi` read-only when present (e.g. `getUserName()` for display)
  and falls back safely when LPE is absent.
- All state is stored under `chat_metadata.lpe_rpg_state`, never in global
  `localStorage` and never in LPE's own state keys.

## Install

1. Place this folder at `SillyTavern/data/<user>/extensions/ST-LPE-RPG`.
2. Enable **ST-LPE-RPG** in *Extensions*.
3. Click the floating **RPG** button (or *Extensions → LPE RPG → Open RPG Panel*).

No build step is required; the extension is plain ES modules.

## Data model

State root (per chat, in `chat_metadata.lpe_rpg_state`):

```js
{
  version: 1,
  chatKey: "...",                    // chat identity guard
  fallback: <RpgState>,              // state before any assistant message
  byUid: { [msgUid]: { [swipe]: <RpgState> } },
  active: { uid, swipe, index } | null
}
```

`RpgState`:

```js
{
  version: 1,
  progression: { level, xp, xpToNext, tier, stage, statPoints, milestones },
  attributes:  { str, dex, con, int, spi },
  resources:   { hp: { cur, max }, mp: { cur, max }, sp: { cur, max } },
  inventory:   [ <Record> ],
  conditions:  [ <Condition> ],
  flags:       { [key]: string | number | boolean }
}
```

`Record` (items, equipment, consumables and skills share one shape):

```js
{
  id, name, kind,          // kind: item | equipment | consumable | skill
  qty, equipped, slot,     // slot: weapon|offhand|armor|head|accessory|trinket
  durability, maxDurability,
  charges, maxCharges,
  mods: { attributes: { str,dex,con,int,spi }, resources: { hp,mp,sp } },
  tags: [], description, unique
}
```

`Condition` (Phase 2):

```js
{
  id, name, kind,            // kind: buff | debuff | status | flag
  remaining, duration, unit, // unit: turns | rounds | permanent
  stacks, stackable, maxStacks,
  mods: { attributes: { str,dex,con,int,spi }, resources: { hp,mp,sp } },
  tags: [], description
}
```

Effective stats = base attributes/resources **+** equipped equipment **+**
passive skills **+** active condition modifiers (scaled by `stacks`), via
`computeEffectiveStats(..., { conditions })`.

## Swipe & chat isolation

- Each assistant message gets a persistent `extra.lpe_rpg_uid`; every swipe stores
  its own snapshot under `byUid[uid][swipe]`.
- A **new swipe** is seeded from the newest snapshot of an *earlier* message (or
  `fallback`) — never from a sibling swipe of the same message — so state cannot
  bleed between swipes.
- `chatKey` mismatch drops foreign snapshots, so state never bleeds across chats.
- `MESSAGE_SWIPED`, `MESSAGE_SWIPE_DELETED`, `MESSAGE_DELETED`, and `CHAT_CHANGED`
  reconcile snapshots; reloading a chat re-reads the persisted snapshot for the
  active message/swipe.

## Conditions & rules (Phase 2)

`src/conditions.js` provides pure helpers:

| Helper | Behavior |
|---|---|
| `normalizeCondition` / `normalizeConditions` | Validate kind/unit/durations, clamp stacks, drop expired entries, de-dupe ids |
| `addOrUpdateCondition` | Add, **stack** (stackable, capped by `maxStacks`), or **refresh/replace**; refreshes duration to the greater remaining |
| `removeCondition` | Remove by id or name |
| `tickConditions` | Decrement finite `turns`/`rounds` by an amount, expire at ≤0, preserve `permanent`; optional `{ unit }` filter |
| `aggregateConditionMods` | Sum attribute/resource mods × `stacks` |

Conditions also feed `computeEffectiveStats` through `{ conditions }`, where each
record's mods are multiplied by its stacks (items.js reads `mods`/`stacks` only,
so there is no import cycle).

### Predicate DSL

Rules are plain objects. A rule tree is exactly one of `all` / `any` / `not` or a
single leaf:

```js
{ all: [
  { level: 13, op: '>=' },
  { tier: 4 },
  { stat: 'str', op: '>=', value: 10 },          // effective by default
  { stat: 'dex', source: 'base', op: '>', value: 5 },
  { resource: 'hp', mode: 'pct', op: '<', value: 30 }, // cur | max | pct
  { stage: 'element', op: '>=' },                 // compares ascension order
  { item: 'Iron Sword', equipped: true },
  { item: 'Potion', minQty: 3 },
  { skill: 'Fireball' },
  { condition: 'Poisoned', minStacks: 2 },
  { flag: 'quest.complete', op: '==', value: true },
  { not: { flag: 'stealth' } },
] }
```

- Operators: `== != > >= < <= has not-has in contains exists not-exists`.
- `evaluateCondition(rule, ctx)` throws on malformed rules; `evaluateRules(rules, ctx)`
  never throws and returns `{ ok, passed, total, results, errors }`.
- `ctx` may pass `{ state, conditions, flags, counters, effective, inventory,
  progression }`; the store-scoped methods fill these from the active snapshot.

## Modules

| File | Responsibility |
|---|---|
| `src/state.js` | Typed state, normalization, isolated store, reconcile/rollback, effective stats, condition/flag/rule methods |
| `src/progression.js` | Tiers (1–7), levels (1–25), XP rollover, stat points, ascension stages |
| `src/items.js` | Record normalization, add/stack/split, equip/unequip, use/consume, durability/charges, modifier aggregation (incl. conditions) |
| `src/conditions.js` | Condition records, stacking/ticking, modifier aggregation, predicate DSL |
| `src/ui.js` | Compact `.lpe-rpg-*` panel for inspection and mutation |
| `index.js` | ST registration, adapter wiring, event lifecycle, `window.__lpeRpgApi` |

## Public API (debug / integration)

```js
window.__lpeRpgApi.getState();
window.__lpeRpgApi.setState(nextState);
window.__lpeRpgApi.getEffectiveStats();
window.__lpeRpgApi.getConditions();
window.__lpeRpgApi.addCondition({ name: 'Poisoned', kind: 'debuff', unit: 'turns', remaining: 3 });
window.__lpeRpgApi.removeCondition('Poisoned');
window.__lpeRpgApi.tickConditions(1);
window.__lpeRpgApi.setFlags({ stealth: true });
window.__lpeRpgApi.evaluateCondition({ level: 13, op: '>=' });
window.__lpeRpgApi.evaluateRules([{ condition: 'Poisoned' }, { stat: 'str', op: '>=', value: 10 }]);
window.__lpeRpgApi.reset();
window.__lpeRpgApi.open();
window.__lpeRpgApi.close();
```

## Tests

```bash
node --test test/*.test.mjs
```

Covers progression/XP/tier transitions, structured item add/equip/unequip/use,
slot and durability/charge behavior, effective stat/resource aggregation,
condition stacking/replacement and duration ticking, predicate evaluation
(`all`/`any`/`not`, stats, tier/level/stage, items, skills, conditions, flags,
malformed rules), condition modifier stacking, and swipe/chat isolation + reload.

## Styling

All classes are namespaced `lpe-rpg-*`, inherit SillyTavern SmartTheme variables
with standalone fallbacks, respond down to narrow widths, and honour
`prefers-reduced-motion`.
