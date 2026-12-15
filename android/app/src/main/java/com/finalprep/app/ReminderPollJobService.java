package com.finalprep.app;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class ReminderPollJobService extends JobService {
    public static final int JOB_ID = 20261215;
    public static final String PREFS_NAME = "finalprep_prefs";
    public static final String KEY_API_BASE = "api_base";
    public static final String KEY_AUTH_TOKEN = "auth_token";

    private volatile boolean cancelled = false;

    public static void schedule(Context context) {
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;
        ComponentName component = new ComponentName(context, ReminderPollJobService.class);
        JobInfo jobInfo = new JobInfo.Builder(JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15L * 60L * 1000L)
                .setPersisted(true)
                .build();
        scheduler.schedule(jobInfo);
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        cancelled = false;
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        final String apiBase = prefs.getString(KEY_API_BASE, "").trim().replaceAll("/+$", "");
        final String token = prefs.getString(KEY_AUTH_TOKEN, "").trim();

        if (apiBase.isEmpty() || token.isEmpty()) {
            return false;
        }

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(apiBase + "/api/reminders/due");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Accept", "application/json");

                int code = conn.getResponseCode();
                if (code == 200 && !cancelled) {
                    StringBuilder sb = new StringBuilder();
                    try (BufferedReader br = new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                    }
                    JSONObject root = new JSONObject(sb.toString());
                    JSONArray items = root.optJSONArray("notifications");
                    if (items != null) {
                        for (int i = 0; i < items.length(); i++) {
                            JSONObject item = items.optJSONObject(i);
                            if (item == null) continue;
                            int id = item.optInt("id", (int) (System.currentTimeMillis() % 1000000) + i);
                            String title = item.optString("title", "期末复习提醒");
                            String body = item.optString("body", "");
                            JSONObject payload = item.optJSONObject("payload");
                            String route = payload != null ? payload.optString("route", "/plan") : "/plan";
                            NotificationHelper.showNotification(getApplicationContext(), id, title, body, route);
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
                jobFinished(params, false);
            }
        }).start();

        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        cancelled = true;
        return true;
    }
}
