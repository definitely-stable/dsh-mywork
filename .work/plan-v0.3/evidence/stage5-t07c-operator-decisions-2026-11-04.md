# Stage5 T07-C — команды владельца для HumanDecision

Дата: 2026-11-04, Asia/Yekaterinburg. База: `a923b31`, рабочая копия `H:/Repo/DSH-MyWork`, ветка `stage5/board-surface`. Runtime: Node `24.22.1`, SQLite `3.53.4`.

## Место в плане

Прочитаны оперативный раздел плана 24, readiness matrix, отчёты T05-A/B/C/D1 и T06/T07, последние коммиты и незакоммиченная доработка reviewer recovery. T05-B/C/D1 повторно не реализовывались. Существующие изменения review-run, board recovery и runtime-инвариантов сохранены.

**Ruling:** перед автоматическим approve → integrate/finalize подключён операторский HumanDecision — это необходимая предпосылка human gate T05-D2, а не разрешение выполнять Git без решения человека. T07-C закрывает application/HTTP binding существующего lifecycle. T05-D2 и весь T07 этим не закрыты.

## Реализация

- `controller/src/human-decision-commands.ts`: единые handlers `pending`, `request`, `answer`, `cancel`, `expire` поверх существующего `HumanDecisionStore`. Схема, транзакции record/artifact/audit/outbox и правила домена переиспользованы. Новых зависимостей и миграций нет.
- `app.ts`: постоянная поверхность `humanDecisions` разрешает текущий store на каждом вызове. Запись требует действующего durable lease; admission hold не запрещает ответ владельца и не снимается ответом. Просроченные решения обрабатываются при активации и существующем safety reconcile.
- Для head-bound ответа путь берётся из durable attempt/worktree только при точном совпадении attempt/task/workspace. Без attempt используется root объявленного workspace. Путь/head из тела HTTP не принимается; отсутствие reader/binding или ошибка чтения оставляет решение открытым. После асинхронного чтения повторно проверяются store и lease; домен проверяет epoch/revision/deadline/head. Это проверка head в момент чтения, не блокировка внешнего Git; будущий consumer интеграции обязан повторно проверить привязки перед эффектом.
- `web-routes.ts`: `GET /api/mywork/v1/decisions/pending?workspaceId=...&taskId=...` и `POST /api/mywork/v1/decisions/answer` с `{operationId, command}`. Inbox содержит текущий `controllerEpoch`, если lease ещё принадлежит контроллеру. Маршруты используют тот же Connection fence, no-store, JSON envelope, 64 KiB body limit и 128-character operationId limit, что moves. Общий JSON reader используется обоими путями.
- Принципал ответа задаётся сервером: один аутентифицированный владелец `{kind:'owner', id:'owner'}`. Actor из тела, self-approval и чужой workspace отклоняются. Worker tool для ответа не добавлен. HTTP не открывает произвольные request/cancel-команды. Полный Result доступен доверенному application caller; HTTP скрывает внутренние adapter error details, сохраняя безопасные details/winner для `GATE_ALREADY_ANSWERED` по Q-14.
- `index.ts`: поставляемый plugin передаёт application handlers в маршруты. Все пять routes монтируются/снимаются вместе и при позднем появлении платформенных сервисов. Экспорты обновлены.

## Проверка и независимое ревью

Новые тесты сначала воспроизвели отсутствие command API. Затем проверены настоящие SQLite/store/application/HTTP handlers, а не подмена доменного lifecycle.

- Нет store/lease: запись, withdrawal и expiry отказывают; inbox не маскирует закрытую БД пустым списком.
- Workspace scope проверяется до чтения checkout. CAS, epoch, неверный/missing head, caller actor, self-approval сохраняют typed refusals.
- Потеря lease/store во время чтения head не пишет ответ в старую БД.
- Lost-response replay переживает новую command instance, epoch и недоступный head: один `gate.decided` audit и outbox event.
- Stop/restart application сохраняет решение; активация закрывает due request как expired.
- Привязка чужого task/workspace не читает checkout. Точный attempt использует только зарегистрированный путь.
- HTTP: fence до доступа к state, owner stamp, workspace/task filters, JSON/size/key limits, malformed bodies, закрытый envelope, replay и отказ подмены actor.
- Q-14: новый operationId после принятого ответа получает `GATE_ALREADY_ANSWERED` и ссылку на выигравшую операцию. Регрессия сначала получила `undefined` вместо `answer`; исправлена сериализация безопасных closure details без выдачи внутренних adapter details.

Независимый reviewer нашёл два Important дефекта; оба исправлены с RED → GREEN:

1. `isWriter()` закрывал ответы во время durable admission hold. Регрессия после restart получила `undefined` вместо epoch `2`; после перехода на `holdsLease()` проходят ответ и startup expiry, admission остаётся закрытым.
2. Нестроковый `decisionId` мог по-разному интерпретироваться SQLite lookup и `String()` в store. Добавлена проверка string/nonblank/max128 для decision/workspace до lookup; boolean-ID collision и malformed HTTP регрессии проходят.

Финальный вердикт reviewer: outstanding Critical/Important нет; scope принят при условии финальной проверки. Reviewer не запускал сборки и тесты.

Целевой набор: **60/60 PASS**, fail/cancelled/skipped **0**. Typecheck workspace и сборка controller — PASS. Логи: `.tmp/stage5-human-targeted.log`, `.tmp/stage5-human-types-final.log`, `.tmp/stage5-human-build.log`.

Первоначальный полный baseline на исходных build outputs: **2014 tests, 1985 PASS, 29 FAIL**, skip/cancelled 0. Сбои Beads: `workspacegate: gate parent ... must exist: Access is denied` в системном TEMP. Повтор реального bd scenario с TEMP/TMP `C:/Reposit/deepseek-harness/.tmp/mywork-stage5-tests` прошёл. Это временные переменные дочернего процесса, не изменение профиля или конфигурации пользователя. Прямой запуск tsdown через node также получил access denied; штатный запуск через pnpm под workspace lock прошёл.

Полный `corepack pnpm run check` с разрешённым TEMP/TMP: **exit 0**, runtime gate/typecheck/build/smoke PASS; **2025/2025 tests PASS**, fail/cancelled/skipped 0; citations PASS (scope=full, 59 исторических advisories); repository ledger PASS (56 карточек, mismatch 0). Лог: `.tmp/stage5-human-final-check.log`, отдельные результаты: `.tmp/checks/27320/`.

После этого прогона в финальный бандл включена последняя правка HTTP `GATE_ALREADY_ANSWERED.details.winner`. Для неё заново прошли controller build, `tsc --noEmit -p packages/controller/tsconfig.json`, целевой набор **60/60** с новой winner-регрессией и smoke. Логи: `.tmp/stage5-human-build.log`, `.tmp/stage5-human-controller-types.log`, `.tmp/stage5-human-targeted.log`, `.tmp/stage5-human-final-smoke.log`. Полный набор после этой локальной правки сериализации повторно не запускался; остальной продуктовый код после полного gate не менялся.

## Что остаётся

- T05-D2: producer human gate интеграции, привязки решения к точному approval/base/head/config/epoch, consumption перед Git, reconcile интеграции и autonomous approve → integrate/finalize.
- Failed/escalated review → durable attention/human decision; composed acceptance worker → reject → successor → approve → integration.
- T08: подтверждённый yield/stop, answer delivery/ack/recovery и возобновление runtime. Ответ в БД не означает delivery или completion.
- GUI inbox/answer controls и CLI adapter к тем же handlers. Browser, live DSH profile, real screen reader и cutover в этом срезе не проверялись и не выполнялись.

Доступ к нескольким отдельным человеческим principal требует отдельного principal port; текущий route намеренно представляет только владельца deployment. Исходные материалы `.claude/`, другие незакоммиченные изменения и живой DSH-профиль не менялись.
