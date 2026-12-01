# Source and distribution

MiniMax created [MiniMax Pet](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps/tree/main/plugins/minimax-ai/minimax-pet). This repository contains the 0.10.0 installable package. See [ARTWORK.md](ARTWORK.md) for all artwork attribution, including Chao Yin from [upstream PR #180](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps/pull/180).

MiniMax Code loads this folder directly. No build or dependency installation is needed. The upstream repository hosts the development tooling for building the distribution and reproducing the robot atlas and vendored Markdown bundle.

Run `node --test test/*.test.mjs` from this folder with Node.js 22 or later to run the included regression tests. They use synthetic fixtures and do not require a MiniMax account or a running desktop client.
