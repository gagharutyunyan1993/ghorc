# Разбор неполадок службы ghorc v2

## Служба «пропала»: команды пишут `access denied`

С 2.2 служба отвечает только процессам с правами администратора. Команда из обычного терминала получает `Denied` —
«access denied: the ghorc service needs a terminal with administrator rights»; служба при этом работает. Повторить из
терминала администратора (Win+X → Терминал (администратор)). Сессии движка, которые должны говорить со службой
(`session`, `submit`, `heartbeat`), тоже должны идти с правами. Хуки ghorc без прав службе ничего не говорят и ошибок не показывают: `SessionStart` добавляет одну строку «the ghorc service takes only clients with administrator rights», защиты работают без службы. Проверить, жива ли служба: `ghorc doctor` из терминала администратора.

Если служба не стартует, а в `C:\ProgramData\ghorc\<учётная запись>\service.log` строка «start failed»: папка,
файл базы или копия herdr принадлежат не Administrators либо это ссылка. Служба такое не чинит: удалить названную
папку или файл из терминала администратора и повторить `ghorc install`.

## Служба не стартует после копирования токена в дом

Токен и chat id Telegram (и `ghorc.db`) класть в `C:\ProgramData\ghorc\<учётная запись>` из PowerShell
(администратор). Файл, скопированный из Git Bash (`cp`), получает владельцем учётную запись, и служба не стартует
(«belongs to another account» в `service.log`, FAIL у `ghorc doctor`). После такой копии:

    icacls <файл> /setowner *S-1-5-32-544

и затем `ghorc doctor`.

## После обновления herdr

Служба запускает не тот `herdr.exe`, что в профиле, а свою копию в `C:\Program Files\ghorc\herdr`. После обновления
herdr из терминала администратора: `ghorc install --herdr "<путь к новому herdr.exe>"` (с теми же прочими опциями,
что и при установке) — команда печатает путь и SHA-256; сверить с выпуском herdr. Затем проверка версии ниже.

## Тревога `herdr_unverified`: проверка новой версии herdr

После обновления herdr служба не нажимает клавиши (диалоги при старте, экран лимита), пока версию не проверил
владелец (протокол, раздел 4.13). Новую версию она видит не позже чем через 10 минут, а после обрыва связи — сразу,
как herdr снова ответит. Строки толчка, отчётов и CI идут. Версия — сервера herdr, из `herdr status server --json`. Тревога
`herdr_unverified:unknown` — сервер несовместим с клиентом (`compatible` или `endpoint_compatible` не `true`) или не
назвал версию: такую версию в `herdr_verified` не добавить, сначала перезапустите сервер herdr. Проверка — на пустой панели, не на рабочей:
отдельная вкладка (`herdr tab create --no-focus --label herdr-check --cwd <папка>`), её `pane_id` — в командах ниже.

1. `herdr status` — версии клиента и сервера совпадают.
2. `herdr pane get <pane_id>` — в ответе `result.pane` есть `terminal_id`; в панели с Claude — ещё `agent`,
   `agent_status` и `agent_session.value`.
3. `herdr pane read <pane_id> --source visible` и то же с `--source recent`: `visible` показывает только экран как он
   сейчас, `recent` — и прокрутку. Служба разбирает диалоги по `visible`: старого текста там быть не должно.
4. Строка в пустую панель: `herdr pane send-text <pane_id> "echo herdr-check"`, затем
   `herdr pane send-keys <pane_id> enter`. Строка появилась и выполнилась один раз.
5. Один диалог доверия: запустить `claude` в новой папке этой вкладки. `herdr pane read <pane_id> --source visible`
   показывает диалог, `ghorc screen classify <сохранённый файл>` называет его `trust`; `herdr pane send-keys <pane_id>
   down` переводит курсор на `Yes`, `enter` отвечает.
6. Всё так — `ghorc config set herdr_verified 0.9.5,<новая версия>`. Что-то не так — версию не добавлять: служба
   продолжит только писать строки.

Вкладку проверки потом закрыть.

## Тревога `subscription_limit_guess` при сломанной работе

Если работу, которая сразу падает, перезапускают с новым `task`, служба считает это двумя разными работами и ставит
«тихий лимит» на 1 ч. Почините работу и снимите лимит: `ghorc clear --limit`.
