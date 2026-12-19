# Разбор неполадок службы ghorc v2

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
