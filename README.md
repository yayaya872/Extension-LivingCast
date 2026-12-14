# Living Cast

Dynamic roleplay for SillyTavern: story outlines with chapters and branches,
relationship state, character agendas, living-world threads, and
per-character memory.

The memory engine evolved from Cast Memory v2.7.0, while the interface is
built specifically for Living Cast. Cast Memory remains frozen in its own
repository. Existing `cast_memory` chat data is migrated one-way into
`living_cast` the first time a chat is opened; the legacy record is left
untouched.

## Dedicated UI

One launcher opens a five-tab app: **物語 / キャラ / 記憶 / 世界 / 設定**.
The story tab holds the current chapter, branch conditions, route flags,
chapter outline, ending candidates, and branch history. Relationship
sliders, subjective memories, living-world threads, locations, and settings
live in the other tabs. There is no separate consultation window or location
float.

## What it does

1. **Story outline setup.** A fresh chat can enter a setup phase: give a
   vague concept, revise the proposal in chat, then register the world,
   characters, locations, 5-8 chapters, per-chapter branch conditions,
   3-5 ending candidates, threads, and the opening scene. The outline is a
   compass, not a script. During play only the current chapter is injected;
   future chapters and endings stay out of the story prompt until the final
   chapter. At scene close the writer judges branch conditions and flags,
   advances the chapter only when its goal or turning point resolved, and
   can revise the remaining outline after a derailment.
2. **Dynamic prompt modules.** Declaration rules live in the extension, not in
   the preset. World/location/character registration formats,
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

- Dynamic prompts: on by default.
- Setup phase prompt for fresh chats: ask / always / never.
- Memory writer connection: profile, main API, OpenAI-compatible, or Ollama.

## Data

Per-chat data lives in `chatMetadata['living_cast']`. Turning the extension
off or un-applying restores raw history.
