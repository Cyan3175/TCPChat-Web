PyBot (小T) — vendored browser build
====================================

These files come from the official Hugging Face PyBot project:

    https://github.com/huggingface/pybot
    https://huggingface.co/spaces/HuggingFaceSwarms/PyBot

PyBot is a rule-based chatbot written entirely in Python ("No weights, no
training, just rules"). It is licensed under the Apache License 2.0 — see
LICENSE-pybot.txt. Pyodide (the CPython build that runs it in the browser) is
MPL-2.0; see the pyodide/ directory below.

What each file is:

    pybot-24cbc0439e07-c4076a39.zip   the bot bundle from the Space: bot/**.pyc
                                      compiled for the Pyodide CPython, plus
                                      norm.json / lines.json (explanation data)
    worker.js                         the Space's Web Worker: loads Pyodide,
                                      unpacks the bundle, answers one turn at a
                                      time (turn / reset protocol)
    pybot_web.py                      the Space's Python glue module around the
                                      bot runtime (load / reset / turn)
    LICENSE-pybot.txt                 Apache License 2.0 from the PyBot repo
    pyodide/                          Pyodide v314.0.7 runtime files, vendored
                                      from the same release the bundle's .pyc
                                      files were compiled for: pyodide.mjs,
                                      pyodide.asm.mjs, pyodide.asm.wasm,
                                      python_stdlib.zip and pyodide-lock.json

The chat client serves this directory from /bot/. 小T runs entirely in the
visitor's browser, so no chat message is ever sent to a third-party service and
there is no runtime CDN dependency. The first visit downloads the bundle
(about 21 MB) and the runtime (about 14 MB); the browser caches both afterwards.

The bundle is immutable per build; it is only replaced when the PyBot source is
upgraded, and then the file name is renamed as well.
