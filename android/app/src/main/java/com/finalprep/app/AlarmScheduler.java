package com.finalprep.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

public final class AlarmScheduler {
    private static final String PREFS = "finalprep_alarms_prefs";
    private static final String KEY_ALARMS_JSON = "alarms_json";
    private static final String KEY_ALARM_IDS = "alarm_ids";

    private AlarmScheduler() {}

    public static void syncAlarms(Context context, String alarmsJson) {
        if (context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        cancelAll(context, prefs);

        if (alarmsJson == null || alarmsJson.trim().isEmpty()) {
            prefs.edit().remove(KEY_ALARMS_JSON).remove(KEY_ALARM_IDS).apply();
            return;
        }

        prefs.edit().putString(KEY_ALARMS_JSON, alarmsJson).apply();
        scheduleFromJson(context, prefs, alarmsJson);
    }

    public static void restoreFromStorage(Context context) {
        if (context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = prefs.getString(KEY_ALARMS_JSON, "");
        if (saved != null && !saved.trim().isEmpty()) {
            scheduleFromJson(context, prefs, saved);
        }
    }

    private static void cancelAll(Context context, SharedPreferences prefs) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        String idsRaw = prefs.getString(KEY_ALARM_IDS, "");
        if (idsRaw == null || idsRaw.isEmpty()) return;
        String[] parts = idsRaw.split(",");
        for (String p : parts) {
            try {
                int id = Integer.parseInt(p.trim());
                Intent intent = new Intent(context, ReminderAlarmReceiver.class);
                PendingIntent pi = PendingIntent.getBroadcast(
                        context,
                        id,
                        intent,
                        PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE
                );
                if (pi != null) {
                    am.cancel(pi);
                    pi.cancel();
                }
            } catch (Exception ignored) {}
        }
    }

    private static void scheduleFromJson(Context context, SharedPreferences prefs, String alarmsJson) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        long now = System.currentTimeMillis();
        StringBuilder scheduledIds = new StringBuilder();

        try {
            JSONArray arr = new JSONArray(alarmsJson);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                int id = obj.optInt("id", 900000 + i);
                long triggerAt = obj.optLong("triggerAtMillis", 0L);
                if (triggerAt <= now - 1000L) continue;
                if (triggerAt < now + 1500L) triggerAt = now + 1500L;

                String title = obj.optString("title", "期末复习提醒");
                String body = obj.optString("body", "");
                String route = obj.optString("route", "/plan");

                Intent intent = new Intent(context, ReminderAlarmReceiver.class);
                intent.putExtra(ReminderAlarmReceiver.EXTRA_ID, id);
                intent.putExtra(ReminderAlarmReceiver.EXTRA_TITLE, title);
                intent.putExtra(ReminderAlarmReceiver.EXTRA_BODY, body);
                intent.putExtra(ReminderAlarmReceiver.EXTRA_ROUTE, route);

                PendingIntent pi = PendingIntent.getBroadcast(
                        context,
                        id,
                        intent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );

                boolean canExact = true;
                if (Build.VERSION.SDK_INT >= 31) {
                    canExact = am.canScheduleExactAlarms();
                }
                if (canExact) {
                    try {
                        am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                    } catch (SecurityException se) {
                        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                    }
                } else {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                }

                if (scheduledIds.length() > 0) scheduledIds.append(',');
                scheduledIds.append(id);
            }
        } catch (Exception ignored) {}

        prefs.edit().putString(KEY_ALARM_IDS, scheduledIds.toString()).apply();
    }
}
