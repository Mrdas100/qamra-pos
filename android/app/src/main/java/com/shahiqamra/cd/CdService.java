package com.shahiqamra.cd;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.view.Display;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

public class CdService extends Service {
  private WebView web; private WindowManager wm; private final Handler h = new Handler(Looper.getMainLooper());

  @Override public IBinder onBind(Intent i) { return null; }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    if (Build.VERSION.SDK_INT >= 26) {
      NotificationChannel ch = new NotificationChannel("cd", "شاشة العميل", NotificationManager.IMPORTANCE_MIN);
      ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(ch);
      Notification n = new Notification.Builder(this, "cd").setContentTitle("شاشة العميل تعمل").setSmallIcon(android.R.drawable.ic_menu_view).build();
      if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE); else startForeground(1, n);
    }
    h.post(this::show);
    return START_STICKY;
  }

  private void show() {
    if (web != null) return;
    DisplayManager dm = (DisplayManager) getSystemService(Context.DISPLAY_SERVICE);
    Display[] ds = dm.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION);
    Display target = null;
    if (ds.length > 0) target = ds[0];
    else for (Display d : dm.getDisplays()) if (d.getDisplayId() != Display.DEFAULT_DISPLAY) { target = d; break; }
    if (target == null) { Toast.makeText(this, "ما لقيت شاشة ثانية", Toast.LENGTH_LONG).show(); h.postDelayed(this::show, 15000); return; }
    SharedPreferences sp = getSharedPreferences("cd", MODE_PRIVATE);
    String url = sp.getString("base", "https://pos.mrdas100.xyz") + "/cd.html?dev=" + sp.getString("dev", "A");
    Context dc = createDisplayContext(target);
    wm = (WindowManager) dc.getSystemService(Context.WINDOW_SERVICE);
    web = new WebView(dc);
    WebSettings s = web.getSettings(); s.setJavaScriptEnabled(true); s.setDomStorageEnabled(true); s.setCacheMode(WebSettings.LOAD_NO_CACHE);
    web.setWebViewClient(new WebViewClient() {
      @Override public void onReceivedError(WebView v, int code, String desc, String failing) { h.postDelayed(() -> v.reload(), 5000); }
    });
    int type = Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
    WindowManager.LayoutParams lp = new WindowManager.LayoutParams(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT, type,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_FULLSCREEN | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
      PixelFormat.OPAQUE);
    try { wm.addView(web, lp); web.loadUrl(url); }
    catch (Exception e) { Toast.makeText(this, "تعذّر العرض: " + e.getMessage(), Toast.LENGTH_LONG).show(); web = null; }
  }

  @Override public void onDestroy() { try { if (web != null) wm.removeView(web); } catch (Exception e) {} web = null; super.onDestroy(); }
}
