# Независимое read-only review T05-C

База: `e711e03`; проверяется незакоммиченный diff и новые implementation/test файлы среза 27. Reviewer — отдельный агент `independent_review`, без истории реализации; исходники, тесты и evidence не редактировал, сборку и полный набор не запускал. Проверял связанный код и изолированные scratch-воспроизведения на Node 24.22.1.

**Итог после полного gate:** approved; оставшихся существенных замечаний в заданном T05-C scope нет. Reviewer проверил фактический gate log (2515/2515, все этапы PASS), fingerprint 557/557 `changed: []` и `git diff --check`.

## Замечания и исправления

1. **Cold/unavailable bypass (P1).** Новая книга с временно недоступным store принимала унаследованную сессию за foreign: provider=1, reservations=0 даже при запрете leadership. Теперь отсутствие первой hydration не доказывает foreign-сессию. Независимая перепроверка: provider=0, вызов отклонён.
2. **Auxiliary request borrowing (P1).** Compaction/title использовал reservation предыдущего шага; summary в 310 tokens учитывался лишь старым estimate=10. Координаты теперь очищаются до `next()` и на `turn/end`; guarded auxiliary purposes отклоняются до provider, пока не имеют собственной reservation/settlement. Ограничение опубликовано, отдельный auxiliary runtime не добавлен.
3. **Abort при потере store (P1).** Синхронная запись отмены из EventTarget выбрасывала необработанную ошибку и завершала процесс. Ошибка записи теперь удерживает локальную отмену и durable консервативное состояние, не выпуская exception из abort callback. После восстановления `acquire` без повторного signal тоже отказывается. Независимый subprocess: exit 0.
4. **Отсутствие production completion proof (P1/P2).** Activation/safety вызывали recovery без proof, поэтому crash-lost вызов навсегда занимал capacity даже после подтверждённого завершения. Подключён асинхронный `sessionController.inspect`, с exact session/turn и own sequence/inherited-cut проверками; synthetic `interrupted`/`forked` не принимаются. Ordinals захватываются до await, будущий retry не наследует старое подтверждение. Возможный расход не возвращается, время окончания не выдумывается.
5. **Failed close оставлял локальный active marker (P1/P2, повторный проход).** При ошибке записи `finally` не освобождал process-local ownership: recovery не переводил durable active в unknown и не запрашивал proof. Cleanup перенесён в `finally`; сама durable capacity остаётся занятой до proof. Независимая последовательность: failed close → no proof = unknown; затем положительный proof = recovered-complete.

Дополнительно исполнитель воспроизвёл и исправил отказ второго шага subagent рецензента: проверяется immutable review-run binding и membership модели сессии, а ближайший subagent-owner не сравнивается с корневой сессией как будто они обязаны совпадать.

## Перепроверки

- Reviewer не нашёл дополнительных конкретных дефектов в cache normalization, persisted per-report pricing, legacy migrations, durable attempt/review counters и UTC task/workspace projection.
- Повторно проверены cold-store, abort-store и failed-close scratch-воспроизведения; исходники не менялись reviewer.
- Исполнителем: 99 профильных тестов, fail/cancelled/skipped 0, после свежей сборки controller; в том числе публичные built exports и subprocess-проверки missing/closed/unreadable store.
- Последний source review исправлений: оставшихся actionable findings нет. После gate reviewer дал итоговый read-only sign-off: approved, no remaining important findings.

Независимый review не заменяет runtime/typecheck/build/smoke/full-test/plan/ledger gate. Рабочий DSH и live-canary не использовались.
