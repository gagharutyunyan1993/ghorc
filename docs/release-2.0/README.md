# ghorc {{version}}

[Русский](#русский) · [English](#english)

## Русский

ghorc 2.0 — только для Windows 11. Фоновая служба ставит задачи проектов в очередь, запускает их и следит за ними.
Окно `ghorc` (значок в трее, уведомления) показывает, что происходит. Плагин Claude Code связывает с этим сессии.

### Установка

1. Запустите установщик этого же выпуска, `ghorc_{{version}}_x64-setup.exe`. Он не подписан: если SmartScreen
   предупреждает, нажмите «Подробнее → Выполнить в любом случае».
2. Из каталога `%LOCALAPPDATA%\Programs\ghorc-app` выполните `.\ghorc.exe install`, затем
   `schtasks /run /tn ghorc-daemon` и проверьте `.\ghorc.exe hello`: `daemon_version` должна быть {{version}}.
3. Добавьте маркетплейс `{{marketplace}}`: `claude plugin marketplace add gagharutyunyan1993/ghorc#{{branch}}`,
   затем `claude plugin install ghorc@{{marketplace}}`.

Включайте только одну из записей: `ghorc@ghorc` (1.1.x) или `ghorc@{{marketplace}}`. Если `ghorc@ghorc` включён
настройками проекта, отключите его там: они сильнее пользовательских.

Откат: `claude plugin disable ghorc@{{marketplace}} --scope user`, затем
`claude plugin enable ghorc@ghorc --scope user`.

### Откуда берутся задачи

Движок проекта (ваша программа, которая решает, что делать) вызывает `ghorc submit`. Служба держит очередь и слоты:
порядок и число задач решает проект. Авторам движка: `docs/v2/engine-guide.md` в репозитории ghorc.

### Как читать окно

| Значок и окно показывают | Что делать |
|---|---|
| «Всё в порядке» | Ничего. Окно можно закрыть: работа продолжится. |
| «Нужно внимание» | Откройте окно. Ждущей сессии ответьте в её терминале; молчащая задача не остановлена. |
| «РАБОТА СТОИТ» (проект) | Перезапустите программу проекта: задачи запускает она. |
| «РАБОТА СТОИТ» (служба не отвечает) | Перезагрузите компьютер: служба запускается вместе с Windows. |
| «Служба не отвечает» | Подождите: окно подключится само, через 5 минут поднимет красную тревогу. |
| «Служба закрывается» | Новых задач не берёт, идущие дорабатывают. |
| «Служба обновляется», «Подключаюсь» | Подождите: это не сбой. |

### Настройки

В окне — «Настройки» внизу главного экрана: сколько задач, тяжёлых проверок и задач одного проекта идёт одновременно
и сколько памяти оставлять свободной. «Сохранить» действует сразу: идущие задачи не прерываются, при уменьшении новые
ждут, при увеличении ждущие стартуют. Значения переживают перезапуск и обновление.

То же из терминала: `.\ghorc.exe config` (значения и откуда они взяты), `.\ghorc.exe config set slots 50`,
`.\ghorc.exe config set slots 2 project_limit 2`. Имена: `slots` (1–256), `heavy_slots` и `project_limit` (от 1 до
`slots`), `min_free_memory_mib` (МиБ, 0 — не ждать память), `max_processes` (по умолчанию 1500) и `max_spawn_ms` (по
умолчанию 1000 мс, не больше 10000); `--json` — для скриптов. Значение, заданное флагом запуска службы, здесь не
меняется.

Когда процессов на машине `max_processes` или больше, или запуск процесса занял `max_spawn_ms` или дольше, новые задачи
ждут, а идущие доживают; окно и `.\ghorc.exe status` называют причину с числами. По числу процессов ожидание кончается,
когда их становится на 5 % меньше предела, а после медленного запуска — когда три замера подряд быстрее 300 мс (это
около трёх минут). Если около минуты подряд процессов слишком много или запуски медленные, поднимается тревога; само ожидание трёх
быстрых запусков поднимает тревогу, только если всё ожидание длится 5 минут без перерыва. 0 — не проверять.

### Только статус сессии

Для проекта, где остаются защиты ghorc 1.1.x, а сессии нужны в окне: `ghorc hook <Event> --status-only` шлёт службе
статус сессии и больше ничего не делает — не проверяет, не отказывает, не печатает. Проект в окне — каталог с
`.claude/ghorc.json`; без этого файла статус не шлётся. Без службы вызов молча кончается.

**Сначала поставьте сборку ghorc с этим режимом.** Более старая не знает флага и работает как обычный хук — с
защитами и отказами. Проверка — только из каталога проекта с `.claude/ghorc.json` (PowerShell): пустой вывод — режим есть, `deny` — сборка старая. Вне такого каталога обе сборки молчат, и проверка ничего не говорит.

```powershell
'{}' | & "$env:LOCALAPPDATA\Programs\ghorc-app\ghorc.exe" hook PreToolUse --status-only
```

Блоку ниже нужна сборка ≥ 2.0.6: более ранняя не шлёт статус на `UserPromptSubmit`. Этот хук вместо
`PreToolUse` запускает ghorc один раз на запрос, а не на каждый вызов инструмента. Цена: после одобренного разрешения
статус «ждёт разрешения» держится до `Stop`.
Имя проекта в окне берётся по корню git: у worktree это имя основного репозитория.

Блок для `.claude/settings.local.json` проекта — путь личный, в общий `.claude/settings.json` в git его не кладите (`<user>` — имя пользователя Windows):

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "SessionStart", "--status-only"] }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "UserPromptSubmit", "--status-only"] }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "PermissionRequest", "--status-only"] }] }],
    "Notification": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "Notification", "--status-only"] }] }],
    "Stop": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "Stop", "--status-only"] }] }],
    "StopFailure": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "StopFailure", "--status-only"] }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "timeout": 5,
      "command": "C:\\Users\\<user>\\AppData\\Local\\Programs\\ghorc-app\\ghorc.exe",
      "args": ["hook", "SessionEnd", "--status-only"] }] }]
  }
}
```

### Обновление

Сначала обновите плагин: новая версия несёт свой установщик. Затем нажмите «Обновить» на полосе «Доступна версия X»
в окне или выполните `<каталог плагина>\bin\ghorc.exe update`.

Идущие задачи не убиваются: служба перестаёт брать новые и ждёт, пока они закончатся. Если установщик не удался,
`update` поднимает старую службу. Если она не поднялась, запустите установщик снова; причину покажет `ghorc update`.
После обновления командой откройте окно из меню «Пуск».

Откат с 2.0.2 на 2.0.1 работает: служба 2.0.1 запускается на той же базе.

## English

ghorc 2.0 is for Windows 11 only. A background service queues, starts and watches the tasks of your projects. The
`ghorc` window (tray icon, notifications) shows what is going on. A Claude Code plugin connects your sessions to it.

### Install

1. Run the installer of this same release, `ghorc_{{version}}_x64-setup.exe`. It is not signed: if SmartScreen warns
   you, choose "More info → Run anyway".
2. In `%LOCALAPPDATA%\Programs\ghorc-app` run `.\ghorc.exe install`, then `schtasks /run /tn ghorc-daemon`, and check
   with `.\ghorc.exe hello` that `daemon_version` is {{version}}.
3. Add the marketplace `{{marketplace}}`: `claude plugin marketplace add gagharutyunyan1993/ghorc#{{branch}}`,
   then `claude plugin install ghorc@{{marketplace}}`.

Keep only one of `ghorc@ghorc` (1.1.x) and `ghorc@{{marketplace}}` enabled. If a project's settings enable
`ghorc@ghorc`, turn it off there, as they override your user settings.

To go back: `claude plugin disable ghorc@{{marketplace}} --scope user`, then
`claude plugin enable ghorc@ghorc --scope user`.

### Where tasks come from

The engine of a project (your program that decides what to do) calls `ghorc submit`. The service holds the queue and
the slots; the project decides the order and number of tasks. Engine authors: see `docs/v2/engine-guide.md` in the
ghorc repository (in Russian).

### Reading the window

| Tray icon and window show | What to do |
|---|---|
| "All good" | Nothing. You can close the window: work continues. |
| "Needs attention" | Open it. Answer a waiting session in its terminal; a silent task has not been stopped. |
| "WORK STALLED" (a project) | Restart the project's program: it is what starts the tasks. |
| "WORK STALLED" (service not responding) | Restart the computer: the service starts with Windows. |
| "Service not responding" | Wait: the window reconnects by itself, and raises a red alarm after 5 minutes. |
| "Service is shutting down" | It takes no new tasks; running ones finish. |
| "Service is updating", "Connecting" | Wait: this is not a failure. |

### Settings

In the window, "Settings" at the bottom of the main screen: how many tasks, heavy checks and tasks of one project run
at once, and how much memory to keep free. "Save" applies at once: running tasks are not interrupted, after lowering a
value new ones wait, after raising it waiting ones start. The values survive a restart and an update.

The same from a terminal: `.\ghorc.exe config` (the values and where each comes from), `.\ghorc.exe config set slots
50`, `.\ghorc.exe config set slots 2 project_limit 2`. Names: `slots` (1–256), `heavy_slots` and `project_limit` (1 to
`slots`), `min_free_memory_mib` (MiB, 0: no wait for memory), `max_processes` (1500 by default) and `max_spawn_ms`
(1000 ms by default, at most 10000); `--json` for scripts. A value set by a start flag of the service is not changed
here.

When the machine has `max_processes` processes or more, or a process start took `max_spawn_ms` or longer, new tasks wait
and running ones go on; the window and `.\ghorc.exe status` say why, with the numbers. The wait for the process count ends
5 % below the limit; the wait after a slow start ends after three measurements in a row under 300 ms (about three
minutes). An alarm is raised if for about a minute the process count
is too high or starts are slow; the wait for the three quick starts alone raises one only if the whole wait lasts 5
minutes without a break. 0: no check.

### Session status only

For a project that keeps the ghorc 1.1.x guards and still wants its sessions in the window: `ghorc hook <Event>
--status-only` tells the service the status of the session and does nothing else — no check, no deny, no output. The
project in the window is the directory with `.claude/ghorc.json`; without that file nothing is sent. Without the
service the call ends silently.

**Install a ghorc build with this mode first.** An older one does not know the flag and runs as the ordinary hook, with
guards and denies. Check only from a project directory that holds `.claude/ghorc.json` (PowerShell): empty output means the mode is there, a
`deny` means the build is old. Outside such a directory both builds print nothing and the check tells nothing.

```powershell
'{}' | & "$env:LOCALAPPDATA\Programs\ghorc-app\ghorc.exe" hook PreToolUse --status-only
```

The `hooks` block for `.claude/settings.local.json` of the project (the path is personal: keep it out of the shared
`.claude/settings.json`) is in the Russian part, under «Только статус сессии».
The block needs a build ≥ 2.0.6: an earlier one sends no status on `UserPromptSubmit`. That hook in place of
`PreToolUse` starts ghorc once per prompt, not once per tool call. The price: after a permission is granted, the status
"waiting for permission" stays until `Stop`.
The project name in the window follows the git root: a worktree shows the name of its main repository.

### Updating

Update the plugin first: the new version brings its own installer. Then press "Update" on the "Version X is available"
banner in the window, or run `<plugin directory>\bin\ghorc.exe update`.

Running tasks are never killed: the service stops taking new ones and waits for the rest to finish. If the installer
fails, `update` brings the old service back. If it does not come back, run the installer again; `ghorc update` in a
terminal shows the reason. After updating from a terminal, open the window from the Start menu.

Going back from 2.0.2 to 2.0.1 works: the 2.0.1 service starts on the same database.
