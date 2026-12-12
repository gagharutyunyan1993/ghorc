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

Пока не делается: для А не проверено всё, что зависит от клона, для Г — всё. Решение — на В2.
