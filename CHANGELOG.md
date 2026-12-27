# Changelog

## 1.6.0

- **Find notes by meaning.** “Find my notes about getting more rest” finds your note about sleep, even if it uses other words. “Find related notes” in the menu lists notes like the open one. A small Ollama model on your computer reads your notes for this. It is off until you agree, and Butler can download the model for you.
- **PDFs.** Open a PDF or add it with @, then ask about it. Scanned PDFs without text cannot be read, and Butler says so.
- **Pictures.** Paste, drop or add them with @ for models that can see. The list of models shows which Ollama models can.
- **Saved prompts.** Type / in an empty message box to pick one. Eight are included, and you can change them or add your own in the settings. Each is also a command, so it can have a hotkey, and they are in the right-click menu of selected text.
- You can drag notes, PDFs and pictures from the file explorer into the message box.
- Rejecting a change that Butler made without a model no longer asks the model to try the same thing.

## 1.5.0

- Butler turns tables that were drawn with lines, as terminals print them, into real tables. It does this itself, at once and without a model, so no word can get lost. Ask for a proper table, or use the start screen, the menu or the command “Turn drawn tables into real ones”.
- “Make this a checklist”, “turn this into bullets” and “make this a numbered list” work at once on selected text, and so does “group this note by tag”. You still approve each change.
- Changing selected text works much better with small models. They send only the new text instead of copying the old one exactly.
- An edit no longer fails because the model left out spaces at the end of a line.
- Butler no longer points models to unrelated notes that only share a common word with your message.
- Drawn tables are sent to models without their lines, which saves thousands of tokens.
- Butler asks again when a model says “Let's proceed” and stops, claims that it cannot edit notes, or sends back the same text.

## 1.4.0

- Butler lists the models you installed with Ollama even while Ollama is off, and starts Ollama when you send a message.
- A new list of models: grouped by where they run, with sizes, the best fit for your computer marked, and a warning for models too large for its memory.
- opencode can use your Ollama models.
- A new look for the panel. Steps in a row fold into one line, commands no longer fill the chat, cards show how many lines change and fold when you answer, and the start screen lists your earlier chats. Less used buttons moved to a menu.
- Long chats use far fewer tokens, because the text of notes from earlier messages is shortened before it is sent again.
- Replies show how many tokens they took and how long, when the server reports it.
- Text that repeats in every request is reused with Anthropic, which costs less.
- The context size for Ollama is chosen to fit your memory. You can still set it yourself.
- Rejecting a change ends the request, so a model can no longer claim it was done.
- Notices use the normal muted color again.

## 1.3.0

- Notes, folders and tags that Butler mentions are links. Click one to open the note, show the folder in the file explorer, or search for the tag. This works in replies, in what Butler says it did, and on cards. Only things that exist in your vault become links.
- The reasoning of models that always think, such as qwen3:4b, no longer appears as part of the answer.
- Models can add a line to a note directly. New tasks and list items follow the style of the list.
- Models on your computer are shown notes whose name fits your message, so “add bread to my shopping list” finds Shopping.md.
- When a model wrongly says it has no tool for a request, or asks for a note it could read itself, Butler asks it once more.
- Tool calls that a small model writes as plain text now run, with the same approval cards.
- Edits take less back and forth, thanks to clearer instructions.
- Ollama frees a model's memory after 10 minutes without use instead of 30.

## 1.2.1

- When a model says it will do something and then stops, Butler asks it once more. If it still does nothing, Butler tells you that nothing was changed.
- Butler can group the lines of a note under a heading for each tag. It moves the lines itself, so even a small model cannot lose or change one.
- Models can rewrite a whole note in one step. The card says how many old lines would be changed or removed.
- Butler tells you when a local model answered without reading a long open note.

## 1.2.0

- Butler knows which note is open and what you selected in it, so you can ask about “this note”. Labels above the message box show what goes along, and you can leave it out.
- Type @ to add notes to a message.
- Right-click selected text and choose “Ask Butler about this”.
- Copy a reply, or insert it into the open note.
- Chats are saved. The last one comes back after a restart, and the clock button lists earlier ones.
- Your own instructions, which Butler follows in every chat.
- Butler knows today's date and where your daily note is.
- You can switch between models and coding agents within a chat, and the new one knows what was said.
- Small local models answer much more reliably, thanks to shorter instructions.
- Starting a new chat while Butler is working no longer puts the old chat's last lines into the new one.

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
