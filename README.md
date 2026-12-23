# Gemini Live call tester

The app uses Python 3 and a browser with WebRTC and microphone access, such as Chrome. Get an API key and add it to `.env` next to `start.py`. [Google AI Studio API keys](https://aistudio.google.com/api-keys)

```dotenv
GEMINI_API_KEY=your_key_here
```

Run this from the project directory.

```sh
python3 start.py
```

The server reads `.env` when you start a conversation, so you can update the file between calls. A nonempty `GEMINI_API_KEY` already exported in your shell takes precedence. Run `unset GEMINI_API_KEY` before launching Python to use the file in that case. Git ignores `.env`.

1. Open [http://127.0.0.1:8765](http://127.0.0.1:8765). Keep the Live 1 defaults for a Nepali call, or edit the model, voice, language, agent instructions, greeting, thinking level, and time limit. Leave the greeting blank to skip it.
2. Choose **Start conversation** and allow microphone access. With the Nepali defaults, Gemini should say **नमस्ते, स्वागत छ! कुरा सुरु गरौँ।** If the browser blocks playback, choose **Play Gemini audio**.
3. Say **मलाई पोखराका दुईवटा घुम्ने ठाउँ सुझाउनुहोस्।** Pause for a reply, then ask **तीमध्ये पहिलो ठाउँमा बिहान जानु राम्रो हुन्छ?** You can type a question in Live 1 and hear the reply. Try muting the microphone or speaking while Gemini is answering to test barge-in.
4. Choose **End conversation**, then open the call under **Saved calls** to review the transcript and stats. Refresh the page to verify the call was saved. Choose **Use saved settings** to run the same setup again.
5. To remove a conversation, open it under **Saved calls**, choose **Delete saved call**, then confirm **Delete call**. Its transcript, settings, and stats are removed from local history.

Use Tab to reach the call and playback buttons. At a narrow window width, the status fields wrap into fewer columns. If you denied microphone access, the status message will tell you how to retry.

## Model and cost

**Live 1** defaults to Nepali (`ne`), Zephyr, minimal thinking, and a five-minute cap. Under **Turn handling**, adjust the pause before a reply and start/end speech sensitivity to test callers who pause or speak softly. **Duplex 1** defaults to English and Fola. It lets you test overlapping speech and backchannels, with an optional standby timeout. Duplex prompts the model to greet through its instructions. [Gemini Live language support](https://aistudio.google.com/docs/live-api/capabilities#supported-languages) · [Duplex configuration](https://aistudio.google.com/docs/live-api/duplex)

**Call stats** use Gemini’s reported token counts when available. Live 1 cost is estimated from the reported token modalities and cache counts. Duplex cost uses reported session time and thinking tokens, with browser elapsed time as a provisional estimate before usage arrives. The display uses published paid rates even for a free-tier key. Google’s actual bill may differ because of free quota, missing usage, pricing changes, and minimums for empty Duplex calls. [Live 1 pricing](https://aistudio.google.com/docs/models/gemini-live-1#pricing) · [Duplex pricing](https://aistudio.google.com/docs/models/gemini-live-duplex-1#pricing)

**First reply** measures connection to the first reply event. **Latest turn** measures from a typed prompt or the end of a user caption to the next reply event, when both are available. These are browser-observed timings. The interruption count comes from Live 1 events, and Duplex can overlap speech without emitting that event.

SQLite stores the call settings, text transcript, usage reports, and stats in `var/gemini-live.sqlite3`. Clear **Save transcript to SQLite** to keep only settings and stats for that call. Audio plays over WebRTC and is never recorded to SQLite. To inspect the saved calls from the terminal, run `sqlite3 var/gemini-live.sqlite3 'SELECT created_at, model, state, duration_ms, stats FROM conversations ORDER BY created_at DESC LIMIT 5;'`.
