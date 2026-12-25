# Иллюстрации для Buffer512

[К началу](../../README.md) · [Протокол обмена](../transfer.md)

| Файл | Как подготовлен |
|---|---|
| [buffer512.jpg](buffer512.jpg) | Обложка создана встроенным генератором изображений и сохранена в JPEG. |
| [architecture.svg](architecture.svg) | Схема вызова MCP от Codex до выбранного проекта на Ubuntu. |
| [protocol.svg](protocol.svg) | Последовательность сообщений C512 с потерей подтверждения по [реализации протокола](../../work/protocol.cjs). |
| [cache.svg](cache.svg) | Результаты трёх запросов `read_source` через имитацию буфера. |
| [mcp.png](mcp.png), [editor.png](editor.png), [calibration.png](calibration.png) | Интерфейс [work/ui.html](../../work/ui.html) в WebKit на Mac. Для иллюстрации использованы тестовые данные журнала, C-код и параметры калибровки. |

## Данные для схемы кэша

За основу взят стенд из [mcp-edits-test.cjs](../../work/mcp-edits-test.cjs) и настоящий [индекс](../../work/project-index.cjs). В тестовую папку положили `main.c` с первыми 170 строками [linux/ui.c](../../linux/ui.c) на коммите `dc49bbf`. В одной сессии с правом чтения трижды вызвали `read_source` с `{"path":"main.c","end_line":170}`. Между вторым и третьим чтением заменили в комментарии `GTK access` на `GTK widget access`. Размер UTF-8 вырос с 8053 до 8060 байт.

Для каждого чтения посчитали пакеты `I512 D` и суммарный размер всех записей от Ubuntu. Запросы со стороны Mac в значения на диаграмме не входят.

| Чтение | Пакетов данных | Всего записей от Ubuntu | Байт от Ubuntu |
|---|---:|---:|---:|
| Первое | 9 | 13 | 4371 |
| Без изменений | 1 | 5 | 301 |
| После правки | 1 | 5 | 530 |

Это один тестовый прогон. Размер ответа зависит от содержимого, заголовков и числа повторов. Для измерения собственного сеанса используй [transfer_stats](../session.md#кэш-и-статистика-передачи).

<details>
<summary>Промпт обложки</summary>

```text
Create a finished ultra-wide 3:1 landscape, dark, premium open-source developer project README banner. The one and only visible text must read exactly "Buffer512" in one line in the left 44% of the image. Large highly legible flat modern bold geometric sans-serif type, Buffer in soft white, 512 in luminous mint #83E5C1, no space. No other words or letters or numbers anywhere, no tagline. Use generous padding. Above the title near the left start of it is a small mark: two slim arrows on separate horizontal lines, upper mint arrow pointing right and lower sky blue arrow pointing left. A clean charcoal navy #10171F background with an almost imperceptible isometric construction grid fading into black near edges. The right 53% is a beautifully crafted isometric product illustration of a compact dark graphite open laptop on the left of the scene and a separate larger dark monitor with a small stand on the right, turned slightly toward one another in three-quarter view. The two screens show only a handful of crisp tiny abstract indented code dashes in muted blue, white and mint on near-black panels. A stream of three tiny mint luminous glass squares flows from one screen to the other above another path of three cyan glass packets returning. Soft green and blue edge lighting reflecting off the cases, precise bevelled detailing on the laptop, beautiful cast shadows, concentrated light. Carefully art-directed minimal composition, crisp linework, finely finished 3D technical editorial illustration, restrained. No person, no brands, no clutter, no stars, no bright background, no extra devices or huge glows, no banners inside the image. Keep the entire scene and typography comfortably in frame.
```

</details>
