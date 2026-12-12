# Этап 6, S6-3: проба маркетплейса

Прогон 12.12, Claude Code 2.1.346, Windows 11 Pro. Способ А, локальный маркетплейс во временном каталоге, свой
`CLAUDE_CONFIG_DIR` и `TEMP`, `GHORC_PIPE` на несуществующее имя. Только `claude plugin ...`, сессий модели — 0,
ничего не опубликовано.

```
node xp/s6-probe.mjs --rc1 <ghorc.exe rc.1> --rc2 <ghorc.exe rc.2>
```

Бинари: `cargo build --release -p ghorc` с `version = "2.0.0-rc.1"`, затем `rc.2`, в `rust/Cargo.toml`; после сборки
файл возвращён. Пакеты собирает `pack-plugin.cjs --release`.

## Локальный git с веткой

`claude plugin marketplace add file:///…/mp.git#release/2.0` — отказ: `Invalid marketplace source format. Try:
owner/repo, https://..., or ./path`. Поэтому все шаги ниже — на источнике `directory` (читается на месте, без клона и
`ref`). Добавление из ветки, `marketplace update` по клону и откат на rc по `ref` локально не проверяются: П1–П3 для А
повторяются после В1 в форме `owner/repo#probe/s6`.

## Способ А

| Шаг | Итог | Что доказано и что нет |
|---|---|---|
| П1 установка rc.1 | Прошёл. Копия `config/plugins/cache/ghorc-v2/ghorc/2.0.0-rc.1/`, `bin/ghorc.exe` на месте, `sha256` `9418792e…f448054f` = собранному | Раскладка кэша и бинарь. Из ветки — нет |
| П2 rc.1 → rc.2 | Прошёл: `marketplace update`, `plugin update` («updated from 2.0.0-rc.1 to 2.0.0-rc.2»), новый exe = собранному, в старой копии `.orphaned_at` | Смена версии. Обновление клона — нет |
| П3 откат на 1.1.1 и обратно | Прошёл: `add` копии `origin/main` (ec910fe), `install ghorc@ghorc`, `disable`/`enable` с `--scope user`; включён один из двух | См. случай vids ниже. Чьи хуки идут, без сессии не видно: смотрит владелец на В6 (вкладка Errors в `/plugin`) |
| П4 источник недоступен | Частично. `marketplace update` — `Failed to refresh marketplace 'ghorc-v2': ENOENT`; `plugin update` — `Plugin "ghorc" not found`; файлы копии остались, но `plugin list` пишет у `ghorc@ghorc-v2` ошибку `Marketplace ghorc-v2 failed to load: cache-miss` | «Уже стоящая копия работает» **не доказано**: у `directory` при пропавшем каталоге запись помечена ошибкой. Нужно повторить на клоне после В1. Ошибка «нет ветки» не получена (форма `file://` отвергнута целиком) |
| П5 новое рабочее дерево | Прошёл: после П2 установка в области проекта даёт rc.2 | H1 **не проверен**: ещё до `marketplace update` такая установка дала rc.2, потому что `directory` читается на месте. Для клона — после В1 |
| П6 первый запуск из кэша | `hook SessionStart`: 24 мс и 17 мс, код 0, вывода нет; `timeout` хука 10 с; `Zone.Identifier` нет | H3 **не измерен**: те же байты уже запускались (`--version` при упаковке), копия локальная, Smart App Control выключен (`VerifiedAndReputablePolicyState` = 0), защита Defender в реальном времени выключена. Текста «служба не запущена» в этом бинаре нет (S6-1) |

### Случай vids (П3, настройки проекта)

У пользователя включён `ghorc@ghorc-v2`, `ghorc@ghorc` выключен; в `.claude/settings.json` одноразового проекта:

| Настройки проекта | `ghorc@ghorc` | `ghorc@ghorc-v2` |
|---|---|---|
| `ghorc@ghorc: true` | включён | **включён тоже** |
| `ghorc@ghorc: false`, `ghorc@ghorc-v2: true` | выключен | включён |
| снова `ghorc@ghorc: true` | включён | включён |

Риск 1 плана подтверждён: настройки проекта с `true` дают две включённые записи `ghorc` одновременно. На В6 в vids
нужно именно `ghorc@ghorc: false`.

## Способ Г

После В1: `url` архива обязан быть `https` и не на локальном хосте, поэтому локально не проверяется. Нужны
опубликованные zip rc.1 и rc.2; `marketplace.json` для них — `tree-g/` из вывода `pack-plugin.cjs --release`
(`--url` задаёт адрес, по умолчанию — выпуск `v<версия>` репозитория из `plugin.json`).

## Выбор способа

12.12 не делался: локально не проверялось всё, что у А зависит от клона, и весь Г. Доводы после В1 — ниже, решение — на В2.

## После В1

Прогон 13.12, Claude Code 2.1.346, Windows 11 Pro. А — из `gagharutyunyan1993/ghorc#probe/s6` (временная ветка-сирота с
`tree-a`), Г — локальный `marketplace.json` из `tree-g` rc.1 со ссылкой на опубликованный zip. Изоляция та же: свой
`CLAUDE_CONFIG_DIR` и `TEMP`, `GHORC_PIPE` на несуществующее имя, только `claude plugin ...`, сессий модели — 0.

```
node xp/s6-probe2.mjs --rc1 <pack rc.1> --rc2 <pack rc.2>
```

Скрипт сам пишет в `probe/s6` (force push, одно удаление и восстановление) и больше никуда. rc.2 собран только для пробы:
временно версия в `rust/Cargo.toml`, `cargo build --release -p ghorc` с окружением `releaseEnv` из `build-release.cjs`,
`pack-plugin.cjs --release`, `check-binary-paths` чисто. `npm run release:build` не брался: он собирает ещё установщик,
пробе он не нужен. Выпуска rc.2 нет; его бинарь лежит в `probe/s6` до удаления ветки.

| Шаг | А (GitHub) | Г (rc.1) |
|---|---|---|
| П1 установка | прошёл | прошёл |
| П2 rc.1 → rc.2 | прошёл | ждёт rc.2 |
| П3 откат на 1.1.1 | прошёл | прошёл |
| П4 недоступный источник | прошёл | прошёл |
| П5 новое рабочее дерево | прошёл | частично |
| П6 первый запуск из кэша | частично | частично |

- **П1.** А: `marketplace add owner/repo#ветка` берётся, клон по SSH, в `known_marketplaces.json` — `source: github`,
  `ref: probe/s6`. Г: zip скачан, `sha256` принят. В обоих копия `cache/ghorc-v2/ghorc/2.0.0-rc.1/`, `bin/ghorc.exe`
  побайтно равен собранному (`32aa0f7c…b078e23`).
- **П2.** А: `marketplace update` заменяет клон, `plugin update` — «updated from 2.0.0-rc.1 to 2.0.0-rc.2», exe равен
  собранному, в старой копии `.orphaned_at`.
- **П3.** `marketplace add gagharutyunyan1993/ghorc` (ветка по умолчанию) даёт 1.1.1; `disable`/`enable` с `--scope user`
  оставляют включённым один из двух. Случай vids тот же, что 12.12: `ghorc@ghorc: true` в проекте при включённом v2 — две
  включённые записи, `false` — одна.
- **П4, А.** Без сети: `marketplace update` — ошибка с обеими попытками (SSH, HTTPS); `plugin update` пишет «already at
  the latest version» **без предупреждения**. Удалённая ветка: `Remote branch probe/s6 not found`, `plugin update` —
  «stays at … couldn't refresh marketplace»; `add` и `install` в чистом профиле отказывают. Стоящая копия: включена, без
  ошибок в `plugin list`, `hook SessionStart` — код 0. Замечание 12.12 (`cache-miss`) относилось только к `directory`.
- **П4, Г.** Несуществующий выпуск: `install` и `update` — `HTTP 404 while downloading plugin archive`. Неверный
  `sha256`: `integrity check failed`, архив не ставится. Без сети: `install` и `update` — `Could not connect`; `update` не
  проходит и при той же версии, то есть ради проверки версии архив качается. Стоящая копия во всех случаях цела, включена,
  хук — код 0.
- **П5.** А: до `marketplace update` (rc.2 уже в ветке) установка в области проекта даёт rc.1, клон не обновляется сам;
  после П2 — rc.2. Г: приходит rc.1; поведение при новой версии — после rc.2.
- **П6.** Первый запуск: 23 мс (А rc.1), 20 мс (Г), при `timeout` 10 с; код 0, текст «служба не отвечает»;
  `Zone.Identifier` нет ни там, ни там. H3 **не измерен**: Smart App Control выключен, защита Defender в реальном времени
  выключена, те же байты уже запускались на этой машине.

**Не проверено:** П2 и H1 для Г (ждут опубликованного rc.2); Г из `marketplace.json` в ветке `release/2.0` (здесь —
локальный каталог, обновление самой записи по клону не проверено); П1 из самой `release/2.0`; версии Claude Code старее
2.1.346; машина без SSH-ключа (успешный клон по HTTPS не наблюдался); чьи хуки идут в живой сессии (В6); H3.

### Доводы для В2 (решает владелец)

- За А: на настоящем клоне прошли все П1–П5, включая обновление; тип записи тот же, что у `ghorc@ghorc`.
- Против А: ≈6,5 МБ бинаря на версию в истории ветки; без сети `plugin update` молча сообщает, что версия последняя.
- За Г: бинаря в git нет; `sha256` проверяет Claude Code; ошибки загрузки и проверки понятные, стоящая копия цела.
- Против Г: обновление и H1 ещё не проверены (нужен опубликованный rc.2); `install` и `update` зависят от доступности
  файла выпуска.
