# Опыты с настоящим `claude.exe` в Job Object (этап 0, риск 7)

Запускает лид, по подписке, не больше 6 коротких запусков `claude -p` с промптом в одно слово.
Стенд — `xp/job-probe` (см. тесты `xp/job-probe/tests/probe.rs`: на заглушке всё зелёное).

## Подготовка (один раз)

```bash
cd D:/Projects/ghorc-v2/.claude/worktrees/s0-probe
bash D:/Projects/ghorc-v2/.claude/ghorc-out/heavy.sh s0-probe cargo build --manifest-path xp/job-probe/Cargo.toml
P=D:/Projects/ghorc-v2/.claude/worktrees/s0-probe/xp/job-probe/target/debug/job-probe.exe
C='C:\Users\Developer\.local\bin\claude.exe'      # обратные косые: CreateProcessW с lpApplicationName=NULL
O=D:/Projects/ghorc-v2/.claude/ghorc-out/xp        # отчёты и логи
mkdir -p "$O" && printf 'ping' > "$O/prompt.txt"
# Для сверки с внешним миром: число node.exe до каждого запуска
powershell -NoProfile -c "(Get-Process node -ErrorAction SilentlyContinue).Count"
```

Каждый запуск пишет `$O/eN.json` (отчёт), `$O/eN.stdout.log`, `$O/eN.stderr.log`.
Поля отчёта: `outcome`, `exit_code`, `duration_ms`, `alive_at_end`, `peak_active_processes`,
`total_processes`, `peak_job_memory_bytes`, `images`, `survivors`, `unverified_pids`, `env_names`.
`ANTHROPIC_*` не попадает в дочернее окружение никогда (из `--inherit` выбрасывается, в `--set` — ошибка).
`conhost.exe` в `images` ожидаем: `CREATE_NO_WINDOW` даёт ребёнку безоконную консоль внутри задания.

Широкий набор окружения (дальше `$WIDE`):
```bash
WIDE=SystemRoot,SystemDrive,windir,COMSPEC,PATH,PATHEXT,TEMP,TMP,USERPROFILE,USERNAME,HOMEDRIVE,HOMEPATH,APPDATA,LOCALAPPDATA,ProgramData,ProgramFiles,ProgramW6432,NUMBER_OF_PROCESSORS,PROCESSOR_ARCHITECTURE,OS
```

## E1. Работает ли в задании без breakaway и без окна; промпт через stdin

```bash
"$P" --out "$O/e1.json" --cwd D:/Projects/ghorc-v2 --inherit "$WIDE" --stdin "$O/prompt.txt" \
  --kill-after-ms 120000 -- "$C" -p --output-format text
```
- Вопрос: стартует ли `claude` внутри задания (`KILL_ON_JOB_CLOSE`, breakaway запрещён), без окна, и берёт ли промпт из stdin.
- Ответ «да»: `outcome=exited`, `exit_code=0`, в `e1.stdout.log` есть ответ модели, окно консоли не мелькнуло (смотрит лид), `survivors=[]`.
- Ответ «нет»: ненулевой код или ошибка в `e1.stderr.log`; особо искать `breakaway`, `access is denied`, `git-bash`, `login`/`API key`.

## E2. Минимальный набор окружения для входа по подписке (узкий)

```bash
"$P" --out "$O/e2.json" --cwd D:/Projects/ghorc-v2 --inherit SystemRoot,USERPROFILE \
  --stdin "$O/prompt.txt" --kill-after-ms 120000 -- "$C" -p --output-format text
```
- Вопрос: хватает ли `SystemRoot` и `USERPROFILE` (учётка лежит в `%USERPROFILE%\.claude`).
- Ответ: `exit_code=0` и ответ в stdout — набор найден, E3 не нужен. Иначе текст ошибки из `e2.stderr.log` подсказывает, какой переменной нет.

## E3. Минимальный набор (средний) — только если E2 не прошёл

```bash
"$P" --out "$O/e3.json" --cwd D:/Projects/ghorc-v2 \
  --inherit SystemRoot,USERPROFILE,HOMEDRIVE,HOMEPATH,APPDATA,LOCALAPPDATA,TEMP,TMP,PATH \
  --stdin "$O/prompt.txt" --kill-after-ms 120000 -- "$C" -p --output-format text
```
- Вопрос: тот же. `PATH` нужен, если `claude` ищет git-bash через `git.exe` (иначе `--set CLAUDE_CODE_GIT_BASH_PATH=...`).
- Ответ: первый из E2/E3/E1 с `exit_code=0` и ответом — минимальный набор; записать его `env_names`.

## E4. Число процессов и пик памяти короткой сессии

Отдельный запуск не нужен: берутся из удачного E1 (широкое окружение, хуки и MCP включены как обычно).
- Вопрос: сколько процессов и памяти у сессии на один короткий ответ.
- Ответ: `peak_active_processes`, `total_processes`, `peak_job_memory_bytes`, `images` из `e1.json`; `alive_at_end` > 1 значит, что при выходе `claude` в задании ещё жили потомки (их убило закрытие задания).

## E5. Отмена посреди работы — остаются ли процессы (хуки node, MCP)

```bash
"$P" --out "$O/e5.json" --cwd D:/Projects/ghorc-v2 --inherit "$WIDE" --stdin "$O/prompt.txt" \
  --kill-after-ms 4000 -- "$C" -p --output-format text
powershell -NoProfile -c "(Get-Process node -ErrorAction SilentlyContinue).Count"
```
- Вопрос: после закрытия задания через 4 с (старт, хуки `SessionStart`, MCP) жив ли кто-то из дерева.
- Ответ «чисто»: `outcome=cancelled`, `survivors=[]`, `unverified_pids=[]`, число `node.exe` вернулось к значению до запуска.
- Если `alive_at_end` мал (≤ 2) — отмена случилась до хуков: повторить с `--kill-after-ms 8000` (это и есть 6-й запуск, тогда E6 пропустить).
- Если `node.exe` вне задания прибавились при `survivors=[]` — кто-то запущен мимо дерева (служба, планировщик): записать как дыру.

## E6. Промпт аргументом при stdin = NUL (сверка с E1)

```bash
"$P" --out "$O/e6.json" --cwd D:/Projects/ghorc-v2 --inherit "$WIDE" \
  --kill-after-ms 120000 -- "$C" -p ping --output-format text
```
- Вопрос: не ждёт ли `claude` stdin, когда он пустой (`NUL`), и совпадает ли поведение с E1.
- Ответ: `exit_code=0`, ответ в stdout, `duration_ms` близка к E1. Зависание до `kill-after-ms` — `claude` ждёт stdin; тогда движок всегда подаёт промпт через stdin.

## Что записать в ответ этапа 0

Для каждого запуска: `outcome`, `exit_code`, `duration_ms`, `peak_active_processes`, `total_processes`,
`peak_job_memory_bytes`, `images`, `survivors`, первые строки stderr при ошибке; итоговый минимальный набор окружения.
