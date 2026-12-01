package com.juicepos.app;
import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
public class MainActivity extends BridgeActivity {
 @Override public void onCreate(Bundle savedInstanceState) {
  super.onCreate(savedInstanceState);
  WebView webView=getBridge().getWebView();
  webView.addJavascriptInterface(new JuicePOSSQLiteBridge(this),"JuicePOSNativeSQLite");
  // addJavascriptInterface takes effect on the next page load.
  webView.post(() -> webView.reload());
 }
}
