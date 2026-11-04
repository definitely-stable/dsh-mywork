# Motion-исследование для MyWork — 2026-11-04

**1. Краткий вывод**

200/150 ms — не проблема: они уже попадают в диапазоны Apple, Atlassian и Material. 2,2 s — не transition, а ambient-сигнал «агент работает»; сравнивать его с 150–400 ms нельзя. Главный дефицит — не easing, а перетаскивание на длинных колонках, подтверждённая сервером «посадка» карточки и правила прерывания. Пастельную палитру и существующие токены не трогаем; библиотеку motion не добавляем; статус до ответа сервера не меняем.

**2. Референсы**

Все страницы открыты 2026-11-04. В скобках — дата изменения, только если она указана на странице.

| Источник, дата | Приём | Применимость | Ограничения |
|---|---|---|---|
| Apple HIG Motion, изм. 2025-09-09, https://developer.apple.com/design/human-interface-guidelines/motion | Motion purposeful/optional; brief/precise; avoid frequent UI motion; let cancel | Тон анимаций, reduced motion, запрет «анимации ради анимации» | Платформенные гайды, не web/kanban |
| Apple HIG Drag and drop, изм. 2023-10-24, https://developer.apple.com/design/human-interface-guidelines/drag-and-drop | Translucent drag image; accept/refuse; auto-scroll; invalid-drop feedback; alternatives | Drag preview, автопрокрутка, отказ | Нативный DnD, не HTML5 |
| Atlassian Motion, дата не указана, https://atlassian.design/foundations/motion | 50–150 ms interactions; 150–400 ms transitions; ease-out bold; high-frequency <150 ms; exit faster | Аудит 200/150/190/2,2 s | Early Access, feature flag; нет kanban |
| Atlassian DnD design, дата не указана, https://atlassian.design/components/pragmatic-drag-and-drop/design-guidelines | Preview ≤280×280, ≤3 fields, no rotation, cards no offset; source 40%; drop line 2px+8px terminal; no line in empty lane; 700 ms flash; optimistic update | Preview, drop line, ack | Optimistic update конфликтует с сервером; библиотека не нужна |
| Atlassian DnD accessibility, дата не указана, https://atlassian.design/components/pragmatic-drag-and-drop/accessibility-guidelines | Alternatives, live region с name/old/new, focus return | Сохранить M/Alt+arrows + menu + live region | Нет таймингов |
| Material 3 / MDC Android Motion, дата не указана, https://github.com/material-components/material-components-android/blob/master/docs/theming/Motion.md и https://m3.material.io/styles/motion/easing-and-duration/tokens-specs | Short 50–200, medium 250–400, extra-long 700–1000; spatial/effects springs, effects without overshoot; container transform 300/250 | 200/150 уже short; статус без bounce; не делать full morph | Android-док, не web; m3-страница не отдала тело |
| Motion.dev Layout animation, дата не указана, https://motion.dev/docs/react-layout-animations | FLIP via transform; layoutScroll; LayoutGroup; View Transitions not interruptible/blocking/less performant | Native FLIP, scroll-aware | Библиотечные детали; библиотеку не добавляем |
| MDN Element.animate / Animation, 2025-12-17 / 2026-08-12, https://developer.mozilla.org/en-US/docs/Web/API/Element/animate и https://developer.mozilla.org/en-US/docs/Web/API/Animation | WAAPI: animate, cancel, finish, commitStyles, getAnimations | Прерывание, cleanup | Только API |
| W3C WCAG 2.3.3, обновлено 2025-09-16, https://www.w3.org/WAI/WCAG22/Understanding/animation-from-interactions.html | Disable non-essential interaction motion; prefers-reduced-motion | Приёмка reduced motion | AAA; не полный motion-спек |

**3. Что уже есть и чего нет**

Полезно и не требует замены: 200 ms вход / 150 ms выход инспектора — в пределах Atlassian 150–400 ms и Material short3/short4; выход быстрее входа, это правильно. 100 ms pressed/scale .98 — в диапазоне 50–150 ms. Исходная карточка при драге 40 % opacity, линия сброса с отрицательными margin не двигает карточки, пустая колонка не показывает линию, запрещённые колонки приглушаются, фокус и live region возвращаются. Ack только после ответа сервера — правильная модель истины.

Косметика: 2,2 s и 1,1 s — это liveness, а не прогресс; 2,2 s выходит за extra-long Material 1000 ms, поэтому это никогда не должно становиться transition. 190 ms ack слишком короткий для подтверждения перемещения; вдобавок он всегда зелёный (`--mw-success`), даже если карточка ушла в error. Scale .98 у исходной карточки можно убрать: Atlassian оставляет только 40 % opacity.

Реально не хватает: анимации перекомпоновки соседей и ограниченного перелёта между колонками; кастомного drag preview; автопрокрутки; rAF-троттлинга gap; политики отмены; подавления анимаций для фоновых snapshot и resize; JS-проверки reduced motion для новых WAAPI-анимаций. Связь карточки с инспектором лучше оставить статической (рамка тона + ID), без morph: инспектор — боковая панель, а не full-screen container transform.

**4. Три приоритетных улучшения**

**1. Drag runtime для 2000 карточек.** Preview: клон ≤280×280, максимум 3 поля (заголовок, статус, приоритет), без поворота и смещения, source 40 %. Gap считать по кэшу середин карточек; обновлять `hoverAt` не чаще одного раза за кадр и только при смене индекса; пересчитывать кэш на scroll/resize/snapshot. Автопрокрутка: зона 48 px у края колонки, 6→24 px/кадр после 200 ms удержания; только внутренний scroller, одна ось за кадр; горизонтально 56 px, 8→28 px/кадр; на время drag принудительно `scroll-behavior: auto` (сейчас `smooth` будет бороться с автопрокруткой); останавливать при уходе указателя, drop, dragend и `document.hidden`. Линия сброса: оставить 3 px в тоне колонки, добавить терминальную точку 6–8 px, не анимировать, в пустой колонке не показывать.

Приёмка: 2000 карточек, колонка на 200 карточек; ≥90 % кадров ≤33 ms, ни одного long task >50 ms, связанного с drag; не более одного обновления hover за кадр; колонка на 50 карточек прокручивается сверху донизу за ≤4 s; нет осцилляции у края; preview ≤280×280; на 360 px drag не запускается случайно, работает move sheet.

**2. Подтверждённая посадка после ответа сервера.** До ack карточка остаётся на месте и dimmed; статус не меняется. После snapshot: в одной колонке — FLIP перемещаемой карточки и соседей, 160 ms, `cubic-bezier(.2,.8,.2,1)`, максимум 8 карточек; на 2000 — только перемещаемая, соседи без анимации. Между колонками — перелёт 200 ms, только если старый и новый rect видимы, расстояние ≤640 px и инспектор не перекрывает траекторию; иначе 120 ms fade + 8 px вертикальная посадка. После посадки — 700 ms tint в тоне целевой колонки, не зелёный «успех», если это error. Reduced motion: статическая рамка 1 px на 700 ms без анимации.

Прерывание: новый move или snapshot отменяет текущую анимацию; новая стартует от текущего вычисленного transform, без очереди; если ack пришёл позже 800 ms, перелёт пропускается, остаётся только flash. `will-change` — только на ≤8 анимируемых карточках, снимать после.

Приёмка: 20 перемещений на 100/500/2000; статус ни разу не меняется до ack; нет long task >50 ms; ≤8 animated nodes; CLS 0; при 4× CPU throttle посадка ≤300 ms; reduced motion — `document.getAnimations()` пуст; отмена на 50/100 ms без скачка >2 px; переход в error даёт danger-tone, а не success.

**3. Motion governor и целостность инспектора.** Бюджет: feedback 80–150 ms, transition 160–220 ms, ambient 1,1/2,2 s только для видимых live-карточек; других длительностей нет. Фоновые snapshot (stream, reconnect, filter) не запускают layout-анимацию: только 120 ms смена цвета чипа у ≤8 видимых карточек; при большем числе — без per-card анимации, обновить live region. При пересечении 640/1100 px включить `data-mw-resizing` на 150 ms и отключить transition у колонок/карточек/инспектора, чтобы resize не проигрывал перекомпоновку.

Инспектор: оставить 200/150 ms, но заменить `setTimeout(150)` на `transitionend` + fallback 180 ms; повторное открытие во время закрытия отменяет закрытие и разворачивается от текущего состояния; фокус возвращать после завершения. На мобильном — тот же fullscreen, без горизонтального перелёта. Связь с карточкой — статическая рамка тона и ID, без shared-element morph.

Приёмка: 20 фоновых обновлений на 2000 — 0 layout-анимаций, ни одного long task >50 ms; 1920→360→1920 без анимированной перекомпоновки; 20 быстрых open/close без застрявшего backdrop и двойного фокуса, закрытие 150±30 ms; reduced motion — ни CSS-, ни WAAPI-анимаций; 10 moves за 10 s — без очереди, одно объявление на подтверждённый move.

**5. Отвергнутые приёмы**

- Optimistic status update (Atlassian рекомендует) — противоречит серверной истине; оптимистично можно двигать только preview и линию сброса.
- Полный перелёт между колонками до ack и View Transitions API — вводят в заблуждение, не прерываются, блокируют pointer events и дороже на многих элементах.
- Motion/Framer Motion как библиотека — не решает серверную подтверждённость и 2000 карточек; WAAPI + CSS достаточно.
- Spring/bounce для статусов и ошибок — effects не должны overshoot; смысл статуса важнее «пружинки».
- Stagger всех карточек и анимация фоновых snapshot — шум и лишняя работа.
- Поворот preview на 4° (исключение Trello) — Atlassian прямо не рекомендует; чужой бренд.
- 350 ms tint колонки на каждую смену gap — задержка; 200 ms из текущего стиля лучше.
- Shared-element morph карточка→инспектор и error shake — лишняя стоимость/движение без информации.

**6. Неопределённости**

Производственного FPS-бенчмарка нет: 24607 DOM, JS 277 ms и Task 825 ms — один dev-прогон, не production. Atlassian Motion — Early Access, без даты; Material m3-страницы не отдали тело, поэтому использован официальный Android-док; Apple HIG — платформенные, не web-гайды. Точная кривая ускорения автопрокрутки — моё инженерное предложение, не цитата: страница Atlassian auto-scroll не открылась. Влияние анимации соседей на внимание не проверено исследованием пользователей — это гипотеза. Распределение задержек ack неизвестно, порог 800 ms — предложение. Поведение HTML5 DnD различается в Chrome/Firefox/Safari и при 125/150 % scaling; нужна кросс-браузерная проверка. WCAG 2.3.3 — AAA, текущий reduced motion хорош, но не является полной сертификацией.

Файлы не изменялись.