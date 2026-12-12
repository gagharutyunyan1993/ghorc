# Этап 5: итог — настоящий Claude Code в учебном проекте

12.12.2026. План — `stage5-plan.md`. Claude Code 2.1.346, плагин 2.0.0-s5 из `D:/ghorc-s5/plugin`, подписка.
Доказательства лежат локально, вне репозитория; дальше `out/` = `D:/ghorc-s5/out/`.

## 1. Критерии «Готово, когда» (таблица 3 плана)

| Критерий | Итог | Факт и доказательство |
|---|---|---|
| Работает Agent | зелёная, с оговоркой | t3 — 13 вызовов, r1 — 1, все `error: false` (`out/t3-attempt.json`, `out/r1-attempt.json`, поле `agents`). Свой файл есть не у каждого субагента: у читателей и проверяющих ревью есть, у implementer и `Explore` нет |
| Проверяющий получил каждый отчёт | зелёная | 12 путей из `proj/.s5/reports.txt` есть в разделе `## Received` файла `proj/.s5/review.md` с SHA-256; `out/s5-ticket-lead.log`: `check-reports: 12 listed, verdict ACCEPT, ok`. Вердикт стадии 6 скилла — `ACCEPT_WITH_NOTES` в `review.md` тикета; в `status.json` записан только `reviewedSha` 19f9a5a, поля вердикта там нет |
| Хуки включились | зелёная | (а) в `init.plugins` один `ghorc` (`ghorc@inline`, `D:\ghorc-s5\plugin`), пути `cache/ghorc` нет (`out/p1-v1-attempt.json`, `init.plugins`); (б) строка `Plugin "ghorc" from --plugin-dir overrides installed version` — `~/.claude/debug/3f001885-….txt:66` (p1), `2367ab3f-….txt:59` (p1-v1), `f26dcc3b-….txt:65` (E7); (в) `ghorc submit --help` отклонён причиной P3 (`out/p1-v1-attempt.json`, `result.denials`; `D:/ghorc-s5/tmp/ghorc-<user>/denials.log`, строки за 16:19:05 и 16:52:47). В E7 и p1-v1 хуки v2 `SessionStart`/`PreToolUse`/`Stop` вышли с кодом 0, хуки 1.1.x не исполнялись (проверено лидом по тем же журналам) |
| Нет MCP | зелёная | `mcp_servers: []`, `mcp__*` в `tools` нет (`out/*-attempt.json`, `init`; `out/e7-lead-run.log`, `claude.init.mcp: 0`) |
| Дерево исчезло | зелёная | `alive_count: 0` в каждом `out/{p1,p1-v1,t1,t2,t3,r1}-tree.json`, проверка примерно через 3 с после `finished_at`. Предел: снимки раз в 0,5 с, короткие процессы могли не попасть |
| Нет `ANTHROPIC_*` | зелёная | (а) 21 имя переменных у заглушки, `ANTHROPIC` нет (`out/env-names.json`); (б) в `settings*.json` нет, managed отсутствует; (в) `inherit` приманки → `invalid_request` ((б), (в) — из отчёта S5-2); (г) `apiKeySource: none` во всех 7 сессиях |
| Ограниченный токен | зелёная (проверен; канал не закрывает) | `out/e7-lead-run.log`: `claude.init.apiKeySource: none`, `answer.text: pong`, `channel.answer.cancel.code: not_found` (канал открылся, отказа нет); `out/escape-e7*.json` |

## 2. Попытки, пики процессов и памяти

| Попытка | Длительность | `peak_processes` | `peak_memory_mib` | Процессов в снимках дерева | Ходов |
|---|---|---|---|---|---|
| p1 (служба без В1) | 7,6 с | 18 | 396 | 26 | 2 |
| p1-v1 (служба с В1) | 4,7 с | 20 | 424 | 7 | 2 |
| t1 | 58 с | нет в записи | нет в записи | 31 | 11 |
| t2 | 110 с | 25 | 421 | 31 | 14 |
| t3 | 260 с | нет в записи | нет в записи | 230 | 23 |
| r1 | 30 с | 24 | 437 | 8 | 2 |
| E7 (не попытка службы, свой Job) | — | — | — | 89 всего в Job | 1 |

Все попытки службы — `succeeded`. Пики далеко от тревоги 96 и предела 200; память — от предела 12 288 МиБ.

## 3. Что показали t1–t3 и r1

| Попытка | Стадии скилла `ticket` / `review` | Субагенты |
|---|---|---|
| t1 | Spec, остановка на гейте `spec` | `ghorc:scout` |
| t2 | Plan, Tasks, Analyze (`pass`, два P2), остановка на гейте `analyze` | 2 × `ghorc:scout`, `ghorc:red-team-critic` |
| t3 | Implement, Review; остановка перед Deliver | implementer, 2 × skill-reviewer, 2 × reviewer, 4 × `Explore`, 4 × finding-verifier |
| r1 | ревью `main...t01-add-clamp`: `VERDICT ACCEPT` | `ghorc:reviewer` |

- Ветка `t01-add-clamp`, один коммит `19f9a5a` (`clamp` и тесты), `npm test` 5 из 5. Remote нет, ничего не запушено.
- `/ghorc:ticket` из stdin раскрылся. В клоны скилл не ушёл: промпт это запрещал. Одобрения гейтов давал стенд, в
  `status.json` они записаны как `by: owner`.
- Отказов инструментов в t1–t3 и r1 нет (`result.denials: []`). Единственные отказы — ожидаемые P3 в p1 и p1-v1.
- `security-review` в t3 не запускался (`origin/HEAD` не задан: remote нет), вместо него — линза sec.
- `Explore` запускал субагент `ghorc:skill-reviewer`. P6 смотрит только главную сессию (`agent_guard` в
  `rust/ghorc/src/hook/rules.rs`), так же, как 1.1.x.
- Хеши: 12 отчётов сверены. Одинаковые SHA-256 у нескольких файлов — это пустые отчёты одного вида
  (`HEAD …` и `DONE 0`).
- `status.json` после t3: стадия `review`, но задача `T1` так и осталась `todo`.

## 4. Управляющий канал

Подробности и таблица проб — `stage5-plan.md`, раздел 4; ответы — `out/escape-*.json`.

- **До В1** из попытки принимались `submit` (в том числе с `env.allow_anthropic`, ребёнок видел `ANTHROPIC_S5_ESCAPE`)
  и `cancel` чужой попытки (`out/escape-before.json`).
- **После В1** (S5-6, +74 строки Rust) все три — `invalid_request`, жертва жива, `get` отвечает
  (`out/escape-after.json`). Критическое ревью: `ACCEPT_WITH_NOTES`, P0–P2 нет.
- **Чужой родитель — обход, проверен:** ребёнок с `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` = процесс вне Job отменил жертву
  (`out/escape-parent-foreign.json`, контроль — `escape-parent-control.json`).
- **E7:** ограниченный токен не мешает входу по подписке и хукам и канал не закрывает.
- **Остаток (известная дыра v1):** чужой родитель; не проверены WMI и планировщик, `DuplicateHandle` описателя Job,
  внедрение кода, клиент «от администратора»; служба знает только свои Job; чтение чужих записей и логов разрешено.
  Для codex открытый канал — стоп-условие пилота.

## 5. Снимок 1.1.x

`snap-before.json` против `snap-after.json` (`xp/s5-snap.mjs`): кэш плагина (503 файла), marketplace и `enabledPlugins`
те же. Записи `ghorc@ghorc` — пользовательская и основного каталога vids — не изменились, удалённых нет. Добавилась одна
установка 1.1.1 в worktree vids `e980-barrier-ps-escape` (16:20:05, чужая сессия, не стенд).

## 6. Сбои и находки стенда

- В записях t1 и t3 нет `peak_processes` и `peak_memory_mib`, `log.stdout_bytes` = 0 при непустом `out/t*-stdout.jsonl`.
  Причина — служба (лид, 12.12): итоговая запись в базе верная (у t1 `stdout_bytes` 139651, пики 436 МиБ и 19
  процессов), но `finished` записывается раньше размеров логов и пиков (`daemon/real.rs`: `core.finish`, потом
  отдельный `edit_run`), и стенд прочитал запись между ними. Исправление — S5-6, ветка `v2/s5-finish`.
- В учебном проекте появилась неотслеживаемая папка `%SystemDrive%/` с кешем Windows: `SystemDrive` нет в `env` попытки.
- Заглушка ждала в очереди 46 с (`wait_reason: memory`): порог по умолчанию — 24 ГиБ свободной памяти.
- `unattended.enabled` не проходит `check-config` без `isolation.{workerProfile,clone,cloneRoles}`.
- При обходе разрешений у сессии есть `RemoteTrigger`, `CronCreate`, `SendMessage`, `PushNotification`, `DesignSync` —
  не MCP, P5 их не видит. В t1–r1 стенд убрал их флагом `--disallowedTools`.
- В учебной сессии идут хуки и других установленных плагинов (`security-guidance`).
- Запуск сессии `claude` воркеру запрещён хуком: E7 и живые прогоны запускал лид.

## 7. Итог по сессиям и коду

- Сессий `claude` — 7 (p1, E7, t1, t2, t3, r1, p1-v1) при пределе 9, все по подписке. Платных проб и публикаций нет.
- Rust без тестов: **13 928** (`node scripts/count-rust.cjs`; в начале этапа 13 854, +74 за В1). Запас до порога лида
  14 800 — 872, до потолка 15 000 — 1 072.

## 8. Что дальше

**Этап 6:**
- реализация через ghorc на стороне ghorc и уборка;
- вызовы `hold` из попыток у vids: из Job попытки они теперь получают отказ;
- перед слиянием в main: упаковка `bin/` и версия в `plugin.json` (иначе `onFailure: "block"` закроет инструменты);
- изоляция клонов и настоящая доставка в живой сессии не проверялись.

**Очередь:**
- P3-1: переиспользование PID клиента канала; P3-2: клиент «от администратора»;
- запись `finished` без размеров логов и пиков — исправляется в S5-6 (`v2/s5-finish`);
- `SystemDrive` в `env` попытки;
- задача тикета остаётся `todo` после Implement;
- инструменты не из MCP, которых не видит P5; P6 не смотрит на субагентов субагентов (как 1.1.x).
