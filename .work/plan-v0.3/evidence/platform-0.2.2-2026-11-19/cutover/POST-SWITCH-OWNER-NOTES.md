# POST-SWITCH — инструкции владельцу (M3 cutover)

> Этот файл записан **до** switch. Если вы читаете его после перезапуска — cutover либо выполнен, либо выполнен
> auto-rollback. Ниже — что проверить, как открыть GUI и как откатиться.

## 1. Что изменилось после switch

- **GUI теперь на DSH 0.2.2-rc.5**, новый профиль (тот, что принят на staging), MyWork 0.2.0 (repack3).
- **Новый адрес GUI:** `http://192.168.31.246:3080/` (explicit LAN bind; без wildcard). Прежний
  `http://127.0.0.1:3080` больше не отвечает. Токен для входа — в свежем boot-логе (см. §4), либо используйте
  сохранённую ссылку: после перезапуска приложение сгенерирует новый token URL в `%USERPROFILE%\.dsh\logs\`.
- **Старые способы запуска запрещены** (R-1): `cmd /k pnpm --dir C:\Reposit\deepseek-harness\deepseek-harness dsh web`
  и старые ярлыки поднимут старый runtime `0.2.0-rc.2` — не использовать.
- **Новый способ запуска (если сервер не запущен):**
  `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"` — обёртка запускает target CLI под pinned Node 24.22.1.
- Launcher Node: pinned **24.22.1** (не системный 26.13.0).

## 2. Как открыть GUI и вернуться в эту сессию

1. Откройте `http://192.168.31.246:3080/` в браузере (если просит токен — возьмите token URL из
   `C:\Users\Dmitry\.dsh\logs\` или из последнего boot-лога; токен не публикуйте).
2. В списке сессий найдите эту сессию (кампания 29) и откройте — DSH восстановит её из live-профиля;
   Lead продолжит с P-24 (post-cutover acceptance), evidence уже на диске.
3. Если страница пустая/ошибка — см. §3.

## 3. Если что-то пошло не так — откат (одна команда)

```
pwsh -NoProfile -ExecutionPolicy Bypass -File "H:\Repo\DSH-MyWork\.work\plan-v0.3\evidence\platform-0.2.2-2026-11-19\cutover\cutover.ps1" -Phase Rollback -OwnerApproved
```

- Если worker умер в неопределённой фазе: `... -Phase Recover -OwnerApproved -CutoverDir <каталог cutover-рана>`
  (каталог — `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313`, см. §4).
- Ручное восстановление: `cutover\MANUAL-RECOVERY.md`; quarantine/backup — в
  `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313\` / quarantine (не удалять: retention P-24 + ≥7 дней).
- После rollback старый профиль/launcher восстанавливаются byte-for-byte (hash-verified), старый сервер стартует
  на прежнем адресе.

## 4. Где смотреть результат switch

- Каталог рана: `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313\` (реальный switch-ран; `runs\real-20261120` — неудачная pre-freeze попытка, Recover по ней откажется «not prepared»); внутри:
  `logs/switch.log`, `reports/switch-result.json`, `reports/verify-report.json`, `logs/server.out.log` (token URL),
  `logs/server.err.log` (не должно быть `skipping profile bundle` для MyWork), `migration-registry.json` (`cutover:true`).
- Evidence кампании (на диске, до switch): `H:\Repo\DSH-MyWork\.work\plan-v0.3\evidence\platform-0.2.2-2026-11-19\`
  — `cutover/PRE-CUTOVER-REPORT.md`, `cutover/P21-DRILL-RESULTS.json`, `p21-rollback-drill.md`, `REPORT.md`.
- Ожидаемые факты: оба MyWork-бандла активны (нет skipped), `runtime.registered=true`, preflight non-refused,
  exact-маршруты `/api/mywork/v1/board/snapshot` и `/api/mywork/v1/events` отвечают MyWork JSON.
- Окно простоя: ориентир ≤120 s (switch 19–27 s по drill; auto-rollback worst case ~41 s).

## 5. Границы

- Браузерная/визуальная приёмка — за владельцем (headless-среда её не доказывает).
- Cutover однонаправленный: rollback безопасен, пока не созданы сессии с payload v3/team ownerName; после их
  появления rollback станет ограниченным. Решение о переключении — по принятой процедуре P-22/P-23.
- Приёмка — за владельцем; статусы кампании — READY_FOR_REVIEW, не «PASS».
