# Changelog

## 1.1.0

- Installed coding agents are found automatically and listed with the models. You can still turn each one off in the settings.
- When an agent such as Claude Code is installed without its connector, Butler shows how to add it.
- An agent is never picked for you, so its approval rules are always shown before it starts.
- On the first run, Butler chooses a model that fits in the computer's memory, and marks models that may be too large.
- New panel layout: a start screen with things to ask, one message box that grows with your text, and a model list that shows where each model runs.
- Replies show headings, lists, bold text, code and links to notes. Images and web links still stay plain text, so nothing is loaded from the internet.
- Cards fold to one line after you answer them. Click one to see its changes again.

## 1.0.0

First release.

- Chat panel with streaming replies, Stop, and approval cards that show what will change
- Local models from Ollama, LM Studio and llama.cpp
- Cloud models from OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI and other OpenAI-compatible servers
- Coding agents over the Agent Client Protocol, including opencode and pi
- Tools to list, search, read, create, edit, move and delete notes
- Undo for a whole request, also after a restart and for changes made by coding agents
- Notes from a project folder, with a rescan that only reads changed files
- Button that opens a terminal in the vault folder
