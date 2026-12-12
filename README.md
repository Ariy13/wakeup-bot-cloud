# WakeUp Druzhe — облачная копия бота

Бот публикует новости в канал https://t.me/wakeupdruzheinfo по расписанию.
Работает без внешних зависимостей (Node.js 18+).

## Запуск

Локально: `node bot.mjs start` (секреты в `.env`).
На хостинге (Render): переменные окружения BOT_TOKEN, CHAT_ID,
START_PAUSED=1, CONTROL_USER, CONTROL_PASS, PORT задаёт хостинг.

При заданном PORT бот поднимает HTTP-сервер управления
(кнопки «запустить / пауза / опубликовать сейчас» + keep-alive).