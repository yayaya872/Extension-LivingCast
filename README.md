# Living Cast

Dynamic roleplay for SillyTavern: initial setup, relationship state,
character agendas, living-world threads, and per-character memory.

The memory engine evolved from Cast Memory v2.7.0, while the interface is
built specifically for Living Cast. Cast Memory remains frozen in its own
repository. Existing `cast_memory` chat data is migrated one-way into
`living_cast` the first time a chat is opened; the legacy record is left
untouched.

## Dedicated UI

One launcher opens a five-tab app: **セットアップ / キャラ / 記憶 / 世界 / 設定**.
Setup confirmation, relationship sliders, subjective memories, living-world
threads, locations, and settings all live there. There is no separate
consultation window or location float.

## What it does

1. **Initial setup phase.** In a fresh chat, Living Cast asks whether to enter
   setup. The main model turns a vague idea into a concrete proposal: world,
   protagonist position, 2-4 main characters, 3-6 places, initial
   relationships, living-world threads, and an opening scene. Revise it in
   chat, then tap **この設定で開始**. The extension converts the final proposal
   into registration data, shows a confirmation sheet, registers it, hides the
   setup conversation from the prompt, and arms the opening scene for the next
   send.
2. **Dynamic prompt modules.** Declaration rules live in the extension, not in
   the preset. Setup rules, world/location/character registration formats,
   relationship guidance, autonomy guidance, and ripe-thread guidance are
   injected only when the current phase and state need them.
3. **Relationship state.** Each character tracks familiarity, trust,
   affection, desire, wariness, and accepted physical distance, plus stage,
   stance, boundary, milestones, and agenda. Numbers stay in the UI; the story
   model receives qualitative bands and concrete boundaries. A stranger does
   not fall merely because the scene turns erotic, desire does not erase a
   boundary, and established intimacy is not renegotiated from zero.
4. **Autonomy and living world.** Characters carry what they want, what they
   protect, their problem, and a next move they can initiate themselves.
   Suspicion, promises, deadlines, third parties, and risks are tracked as
   threads. A ripe thread surfaces causally, at most one at a time.
5. **Per-character memory.** Inherited from Cast Memory: the main model
   declares presence and places, a sub-model writes subjective memories at
   scene close, and only memory-covered history is hidden. The same writer
   call now also updates relationship deltas, agendas, and threads.

## Install

In SillyTavern: Extensions -> Install extension -> paste:

```text
https://github.com/yayaya872/Extension-LivingCast
```

Turn Cast Memory OFF for chats using Living Cast to avoid double injection.
Remove old Cast Memory / Living Cast declaration rules from the preset when
dynamic prompts are enabled.

## Settings

- New-chat setup prompt: ask / always ask / never ask.
- Dynamic prompts: on by default.
- Memory writer connection: profile, main API, OpenAI-compatible, or Ollama.
  Setup extraction falls back to the main connection when no profile is
  selected.

## Data

Per-chat data lives in `chatMetadata['living_cast']`. Turning the extension
off or un-applying restores raw history. Setup conversation hiding can be
undone from the Setup tab.
