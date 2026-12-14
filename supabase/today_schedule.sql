-- Schedules the morning brief (10:00 am IST = 04:30 UTC) and the evening close (6:00 pm IST = 12:30 UTC).
-- Both are sent by the Telegram bot, privately, to every connected admin (you and your partners).
-- Before running:
--   1. Run add_today.sql once.
--   2. Redeploy the bot:   supabase functions deploy ops-telegram-bot --no-verify-jwt
--   3. The bot uses the same NP_DIGEST_SECRET as the 8 pm team digest. If you never set it:
--        supabase secrets set NP_DIGEST_SECRET=<any long random text>
--      Optional: NP_APP_URL=<your ops app link> adds an "Open Today in the app" button.
--   4. The lines below switch on pg_cron and pg_net for you.
-- Then replace YOUR-PROJECT-REF and SAME-AS-NP_DIGEST_SECRET below and run this.
-- Turns on the two Supabase extensions this needs (free, built in). Safe to run again.
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
create extension if not exists pg_net with schema extensions;

select cron.unschedule('np-morning-brief') where exists (select 1 from cron.job where jobname = 'np-morning-brief');
select cron.unschedule('np-evening-close') where exists (select 1 from cron.job where jobname = 'np-evening-close');

select cron.schedule('np-morning-brief', '30 4 * * *', $$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/ops-telegram-bot',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-digest-secret', 'SAME-AS-NP_DIGEST_SECRET'),
    body := '{"job":"brief"}'::jsonb
  );
$$);

select cron.schedule('np-evening-close', '30 12 * * *', $$
  select net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/ops-telegram-bot',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-digest-secret', 'SAME-AS-NP_DIGEST_SECRET'),
    body := '{"job":"close"}'::jsonb
  );
$$);
