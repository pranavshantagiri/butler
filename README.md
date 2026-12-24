# Butler

Your AI assistant for Obsidian. Ask for something in the sidebar, look at the proposed changes, and apply or reject them. Butler works with models on your own computer, cloud models with your own key, and coding agents such as opencode and pi.

![The Butler panel showing a proposed note with Apply and Reject buttons](docs/panel.png)

## What it does

- **Reads and changes notes.** It can list, search, read, create, edit, move and delete notes. Every change is shown first, and nothing happens until you approve it.
- **Knows what you are looking at.** Ask about “this note” or the text you selected, or type @ to add other notes. Labels above the message box show what goes along with your message.
- **Links to your vault.** Click a note, folder or tag that Butler mentions to open it, show it in the file explorer, or search for it.
- **Remembers.** Chats are saved, and your own instructions apply to every chat.
- **Undoes a whole request at once.** The change log survives a restart. If you edited a file in the meantime, Butler warns you first.
- **Turns a project into notes.** Point it at a folder outside the vault and it writes an overview, an architecture note and a task list that cite the source files. Later scans only read changed files and never replace a note you edited.
- **Opens a terminal** in your vault folder.

## Choose what runs it

| | Examples | Setup |
| --- | --- | --- |
| Local models | Ollama, LM Studio, llama.cpp | Butler lists the models you installed with Ollama, even while Ollama is off, and starts it when you send a message. For the others, start the server first. |
| Cloud models | OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, any OpenAI-compatible server | Add your key in the settings. |
| Coding agents | opencode, pi, Claude Code, Codex, Gemini CLI, GitHub Copilot, Qwen Code, Kimi Code, Goose, any program that speaks the [Agent Client Protocol](https://agentclientprotocol.com) | Install the agent and sign in to it once. Butler finds it and lists it with the models. pi, Claude Code and Codex also need a connector, and Butler shows the command for it. |

To start with a local model, install [Ollama](https://ollama.com), run `ollama pull qwen3:1.7b`, and open the list of models in the panel. The list marks the model that fits your computer best. Models need tool support to work with notes. Others are marked “chat only”, and models that may not fit in your memory are marked too. Very small models often misunderstand requests, so use the largest one your computer runs comfortably, such as `qwen3:8b` with a good graphics card. Without a graphics card, models that always think first, such as `qwen3:4b`, can take minutes. `qwen3:1.7b` is much faster and handles simple edits, but do not rely on it for questions about long notes.

opencode can use your Ollama models too: pick one under **Model** below the message box. It sends long instructions with every message, so on a computer without a graphics card an answer can take minutes. Choosing the model itself in Butler is much faster.

**Tokens.** Butler shows how many tokens a reply took when the server reports it. Text of notes from earlier messages is shortened before it is sent again, and the model can read the note again if it needs to. Repeated text is marked for reuse with Anthropic, which charges less for it. For Ollama, Butler picks a context size that fits your memory, which you can change in the settings.

## Install

In Obsidian, open **Settings → Community plugins → Browse** and search for Butler.

If it is not listed there yet, download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/pranavshantagiri/butler/releases/latest) into `.obsidian/plugins/butler` in your vault, then turn Butler on under **Community plugins**.

Butler needs the desktop app, version 1.11.4 or later.

## Privacy and safety

**Network use.** Butler has no telemetry and no server of its own. It connects only to:

- the local servers in your settings, at addresses on your computer
- cloud services you added a key for, and other servers you added yourself

When you use a cloud model, your messages and the notes it reads are sent to that service. The line under the message box always says where they go. Each message includes the date, the name of the note you have open, the text you selected in it, and the text of notes you added with @. Models on your computer also get the text of a short open note and, for notes whose name fits your message, the names and the text of a short one. Your instructions and the place of today's daily note are sent too. You can turn off the open note in the settings. These services need an account and may charge you. Keys are kept in Obsidian’s secret storage, not in the plugin’s settings file.

**Saved chats.** Your last 30 chats are kept in `chats.json` in the plugin's folder, including note text a model read. You can turn this off and delete them in the settings.

**Files outside the vault.** Butler reads folders outside the vault only if you add them as projects, and never changes them. It skips key files, `.env` files, dependencies, build output, binaries and files over 200 KB.

**Inside the vault.** Models cannot reach Obsidian’s settings, hidden folders, or anything outside the vault through links. Deleted notes go to the trash. A change is checked again when you press Apply, and refused if the file is no longer what the card showed. If you let new notes be applied without asking, remember that Obsidian loads images from addresses in notes you open.

**Coding agents are different.** They are separate programs that run with your permissions. Butler starts them in your vault folder but cannot limit them:

- They can read and change files outside the vault, run commands, and send data to their own service.
- opencode is told to ask before it edits files or runs commands. pi never asks. The others follow their own settings.
- Butler compares the vault before and after each request, so Undo covers the text files an agent changed there. It does not cover other kinds of files, files over 2 MB, or anything outside the vault.

**Programs.** To find coding agents, Butler looks at the names of installed programs, without running them. To list your Ollama models while Ollama is off, it reads the list Ollama keeps on your disk (usually `.ollama/models` in your home folder). It starts a program only when you use a coding agent, the terminal button, or an Ollama model while Ollama is off. Ollama then keeps running, as if you had started it yourself.

## Development

```bash
npm install
npm run dev     # rebuild on change
npm test
npm run lint
npm run build
```

`src/agent.ts`, `src/paths.ts`, `src/undo.ts`, `src/acp.ts`, `src/scan.ts` and the model servers do not import Obsidian, so the tests run without it. See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## License

[MIT](LICENSE)
