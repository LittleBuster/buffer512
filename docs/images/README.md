# Иллюстрации для Buffer512

[К началу](../../README.md) · [Протокол обмена](../transfer.md)

| Файл | Как подготовлен |
|---|---|
| [buffer512.jpg](buffer512.jpg) | Обложка создана встроенным генератором изображений и сохранена в JPEG. |
| [architecture.svg](architecture.svg) | Схема вызова MCP от Codex до выбранного проекта на Ubuntu. |
| [protocol.svg](protocol.svg) | Последовательность сообщений C512 с потерей подтверждения по [реализации протокола](../../src/transport/protocol.cts). |
| [cache.svg](cache.svg) | Результаты трёх запросов `read_source` через имитацию буфера. |
| [mcp.png](mcp.png), [editor.png](editor.png), [calibration.png](calibration.png) | Снимки интерфейса в WebKit на Mac с тестовым журналом, C-кодом и параметрами калибровки. Исходники окна — [разметка](../../src/renderer/ui.html), [стили](../../src/renderer/ui.css) и [логика на TypeScript](../../src/renderer/ui.ts). |

## Схемы по разделам

| Тема | Иллюстрации и источник данных |
|---|---|
| Установка | [Выбор двух пакетов](quick-start.svg) и [публикация выпуска](release.svg) соответствуют матрице [GitHub Actions](../../.github/workflows/build.yml). |
| Тест буфера | [Лимиты пакетов](limits.svg) взяты из примера на вкладке «Тест буфера». Они относятся к передаче текста на вкладке «Код». |
| Подключение | [Настройки Codex](codex-setup.svg) и [сверка кода](pairing.svg) показывают порядок действий. Код вымышлен. Для подключения используй цифры из своей сессии. |
| Команды | [Распределение 110 команд](commands.svg) по восьми разделам [справочника MCP](../mcp.md). Длина каждой дуги пропорциональна числу команд. |
| Чтение кода | [Размер файла](file-limits.svg), [снимок и рабочая копия](reading.svg), [обновление индекса](index-refresh.svg) по [описанию индекса](../index.md). |
| Драйвер SPI | [Граф вызовов](calls.svg) и [условная компиляция](ifdefs.svg) на учебных примерах. [Микросхема и сигналы](spi-driver.jpg) — иллюстрация к задаче о драйвере, без привязки к конкретной модели или измерению. |
| Изменение кода | [Контрольная точка и откат](rollback.svg) по [правилам предпросмотра](../editing.md#предпросмотр-и-применение). |
| Передача | [Пакет из восьми чтений](batch.svg) показывает порядок ответов при параллельной работе на Ubuntu. |
| Git | [Сравнение веток](branches.svg) на примере двух независимых изменений истории и [подготовка коммита](staging.svg). Пунктиром показано возможное слияние. |
| Данные и связь | [Хранение на двух компьютерах](storage.svg) и [проверка связи](connection-test.svg) по [инструкции подключения](../connection.md). |
| Диагностика | [Проверка команды и поиск ошибки](operation-status.svg) показывает разницу между [идентификатором команды MCP](../session.md#проверка-результата-операции) и [ID события в локальном журнале](../connection.md#файлы-ошибок-обмена). |

Статус сборки в шапке README показывает GitHub Actions для ветки `main`. Остальные [значки](../badges) хранятся в репозитории. При изменении списка команд обнови числа в справочнике, в README, на [диаграмме](commands.svg) и на значках [MCP](../badges/mcp.svg) и [Git](../badges/git.svg).

<details>
<summary>Промпт иллюстрации SPI для встроенного генератора изображений</summary>

```text
Create a single ultra-wide 3:1 cinematic horizontal editorial illustration for the SPI flash driver chapter of Buffer512, a dark navy and mint developer handbook. Premium dark-mode isometric 3D technical art, a macro close-up along a matte midnight-navy printed circuit board filling the full canvas. On the left third a large realistic black graphite 8-pin SOIC SPI flash memory chip with a tiny pin-one dot, blank top, four neatly bent silver gull-wing pins on each of its two long edges, perfectly seated on copper pads. From the chip, a few precise parallel turquoise and ice-blue luminous PCB traces flow to the right with tasteful 45-degree bends and small vias. At right they transition into a gorgeous floating translucent smoked-glass logic analyzer pane showing two crisp sparse square-wave digital traces, mint clock above and blue data below, on a very subtle technical grid, no labels. The entire composition should read instantly even at 800 px. Camera angled from slightly above. Low-key studio lighting, fine highlights, quiet unlit areas, realistic soft cast shadows, delicate metallic reflections, enough margin around the main subjects. Clean restrained color palette charcoal navy, seafoam #83e5c1, sky blue #70c4fa. A single unified scene without panels or borders. No text, lettering, digits, logos, watermarks, robots, people, cables or stray symbols.
```

</details>

## Данные для схемы кэша

За основу взят стенд из [mcp-edits-test.cjs](../../tests/mcp/mcp-edits-test.cjs) и настоящий [индекс](../../src/project/project-index.cts). В тестовую папку положили `main.c` с первыми 170 строками [linux/ui.c](https://github.com/LittleBuster/buffer512/blob/dc49bbf64e85a70dfdfac884f4ad5e524fd6a186/linux/ui.c) на коммите `dc49bbf`. В одной сессии с правом чтения трижды вызвали `read_source` с `{"path":"main.c","end_line":170}`. Между вторым и третьим чтением заменили в комментарии `GTK access` на `GTK widget access`. Размер UTF-8 вырос с 8053 до 8060 байт.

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
