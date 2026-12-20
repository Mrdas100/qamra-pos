package com.shahiqamra.cd;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Display;
import android.view.Gravity;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    SharedPreferences sp = getSharedPreferences("cd", MODE_PRIVATE);
    LinearLayout l = new LinearLayout(this); l.setOrientation(LinearLayout.VERTICAL); l.setPadding(48, 48, 48, 48); l.setGravity(Gravity.CENTER_HORIZONTAL);
    TextView t = new TextView(this); t.setTextSize(22); t.setText("شاشة قمرا — شاشة العميل"); l.addView(t);
    DisplayManager dm = (DisplayManager) getSystemService(Context.DISPLAY_SERVICE);
    Display[] all = dm.getDisplays(); Display[] pres = dm.getDisplays(DisplayManager.DISPLAY_CATEGORY_PRESENTATION);
    StringBuilder sb = new StringBuilder("\nالشاشات: " + all.length + " (شاشات عرض إضافية: " + pres.length + ")\n");
    for (Display d : all) sb.append("• #").append(d.getDisplayId()).append(" ").append(d.getName()).append("\n");
    TextView info = new TextView(this); info.setTextSize(16); info.setText(sb.toString()); l.addView(info);
    TextView lb = new TextView(this); lb.setText("رمز جهاز الكاشير (مثل A):"); l.addView(lb);
    EditText dev = new EditText(this); dev.setText(sp.getString("dev", "A")); l.addView(dev);
    TextView lu = new TextView(this); lu.setText("رابط الخادم:"); l.addView(lu);
    EditText url = new EditText(this); url.setText(sp.getString("base", "https://pos.mrdas100.xyz")); l.addView(url);
    Button go = new Button(this); go.setText("تشغيل شاشة العميل"); l.addView(go);
    Button stop = new Button(this); stop.setText("إيقاف"); l.addView(stop);
    go.setOnClickListener(v -> {
      sp.edit().putString("dev", dev.getText().toString().trim().toUpperCase()).putString("base", url.getText().toString().trim()).putBoolean("on", true).apply();
      if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(this)) {
        startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
        info.setText(sb + "\nفعّل «الظهور فوق التطبيقات» ثم ارجع واضغط تشغيل.");
        return;
      }
      Intent i = new Intent(this, CdService.class);
      if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
      finish();
    });
    stop.setOnClickListener(v -> { sp.edit().putBoolean("on", false).apply(); stopService(new Intent(this, CdService.class)); });
    setContentView(l);
  }
}
