package com.shahiqamra.cd;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

public class Boot extends BroadcastReceiver {
  @Override public void onReceive(Context c, Intent in) {
    if (!c.getSharedPreferences("cd", Context.MODE_PRIVATE).getBoolean("on", false)) return;
    Intent i = new Intent(c, CdService.class);
    if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
  }
}
