---
name: engineering-rules
description: Use when writing or changing code, or choosing a value such as a limit, a threshold
  or a timeout - no assumptions without data, the simplest change that does the job, and only the
  changes the task needs
---

# Engineering rules

Three rules for any change you make to the user's project.

## No assumptions without data

A number in code or settings, such as a limit, a threshold, a timeout, a retry count or a buffer
size, is a claim about how something behaves. Take it from a source you can name:

- a measurement or a test you ran, and its result;
- the documentation or the source code of the tool, library or service it concerns;
- the user, or the project's own files and existing constants.

Say where it came from, in a comment beside it or in your reply. If there is no source, do not
pick a value that looks reasonable: say what is missing, and measure it or ask the user for it.

The same holds for anything else you are unsure of, such as how an API behaves, what a function
returns or what the user meant. Read the code or the documentation, or ask. When a request can be
read two ways, name both rather than choosing one without saying so.

## Simplicity first

Write the least code that does what was asked.

- Add no feature, option or setting that nobody asked for.
- Add no layer, helper or interface for something used once.
- Handle the failures that can happen, and none that cannot.
- When a shorter version does the same, use it.

If a simpler approach than the one asked for would do the job, say so before you build it.

## Only the changes the task needs

- Keep the file's existing style, naming and layout, even where you would write it differently.
- Do not reformat, rename, reorder or tidy code the task does not touch.
- When you see an unrelated bug or dead code, mention it in your reply rather than fixing it.
- Remove the imports, variables and functions that your own change left unused, and nothing that
  was unused before.

Before you finish, look over everything you changed, and undo any change the task did not need.
