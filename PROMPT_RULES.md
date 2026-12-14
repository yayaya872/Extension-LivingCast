# Living Cast prompt rules

No preset block is required when **dynamic prompts** are enabled.

The extension injects only the modules needed for the current phase and state:

- setup-phase proposal rules
- stage / place declaration rules
- world, character, and location registration formats when needed
- relationship, boundary, and autonomy guidance
- ripe living-world thread guidance

If dynamic prompts are disabled, the story model must be given equivalent
declaration rules by the card or preset. The block syntax is documented in
`index.js` (`buildDynamicPrompt`).
