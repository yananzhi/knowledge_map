---
name: skill-2
title: "学习页面计时器"
description: "生成或修改知识页面的 HTML（page:intro 等）时用：页尾加计时器面板，用 localStorage 记录本页学习时长。只聊天不碰页面时不要用。"
version: 1
---
## 学习页面计时器

每次生成或修改知识页面时，在页尾加一个计时器面板：

1. 面板含"开始学习"与"暂停"两个按钮，以及已学时长显示。
2. 用 localStorage 记录本页累计学习时长，键名前缀固定为 studyTimer.<node_id>。
3. 计时逻辑用内联 JavaScript 实现，不要依赖外部库。
