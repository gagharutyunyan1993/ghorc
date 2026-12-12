# Служба и окно: установка, обновление, удаление (Windows 11)

Служба ставится только установщиком, в `%LOCALAPPDATA%\Programs\ghorc-app` (данные — `%LOCALAPPDATA%\ghorc`).
`ghorc install` из каталога плагина отказывает: обновление плагина этот каталог удаляет. Ниже `ghorc` — это
`%LOCALAPPDATA%\Programs\ghorc-app\ghorc.exe`, а не `bin\ghorc.exe` плагина.

## Установка

1. Установщик.
2. `ghorc install` (команду тревоги и прочие опции передать здесь).
3. `schtasks /run /tn ghorc-daemon` — `install` только регистрирует задания, служба стартовала бы при входе.
4. `ghorc hello` — `proto` и `daemon_version` равны версии плагина.

## Обновление

1. `ghorc drain`, дождаться конца идущих попыток (`ghorc list --states starting,running` перестаёт отвечать).
2. Установщик. Он сам делает `drain` и `uninstall` (задания и служба), ждёт освобождения `ghorcd.exe` и только потом
   меняет файлы. При идущей попытке он ничего не меняет (код 3, служба уже не берёт новые) — повторить после её конца.
3. `ghorc install`, `schtasks /run /tn ghorc-daemon`, `ghorc hello`.

Задания удаляются вместе со своими опциями, поэтому `install` после обновления повторяется с теми же опциями.
После `drain` проверка `ghorc-check` службу сама не поднимает.

Если служба ставилась со своим `--pipe`, перед установщиком задать `GHORC_PIPE` с тем же именем: без него установщик
не увидит идущих попыток.

## Удаление

Удалить «ghorc» в параметрах Windows: удаляющая программа делает те же `drain` и `uninstall` и отказывает при идущих
попытках. Данные службы (`%LOCALAPPDATA%\ghorc`) остаются.

## Сборка и проверка состава

Из `rust/ghorc-app`: `cargo tauri build --config tauri.installer.conf.json`, затем из корня репозитория
`node scripts/check-installer.cjs rust/target/release/bundle/nsis/<файл установщика>.exe` (нужен 7-Zip). Состав —
только `ghorc.exe`, `ghorcd.exe`, `ghorc-app.exe`, `uninstall.exe`.

Стенд установщика (свои имена заданий и каталог, без реестра):
`cargo test -p ghorc --test installer -- --ignored`.
