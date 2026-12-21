# دليل نشر وتشغيل تطبيق الثريا – AL THURAYA

## 1. هوية التطبيق
- **اسم التطبيق**: الثريا – AL THURAYA
- **معرّف الحزمة (Package Name)**: `com.thuraya.messenger`
- **ملفات النشر المضافة**: `Dockerfile`, `.dockerignore`, `render.yaml`, `.nvmrc`, `.github/workflows/build-apk.yml`.

## 2. إصلاح خطأ 404 ونشر الخادم على Google Cloud Run
1. ارفع المشروع إلى **GitHub** (من أيقونة GitHub أعلى AI Studio -> **Save / Push**).
2. افتح **Google Cloud Console** -> **Cloud Run** -> **Deploy container** -> اختر **Continuously deploy from a repository (GitHub)**.
3. اختر مستودع التطبيق ثم:
   - **Build Type**: `Dockerfile` (سيقرأ `/Dockerfile` تلقائياً ويثبّت Node 22 ويبني `dist/` ويشغّل الخادم).
   - **Authentication**: `Allow unauthenticated invocations` (مهم جداً حتى لا يعطي التطبيق 401/403).
   - **Container port**: `8080`.
4. بعد اكتمال النشر ستظهر لك **URL** تنتهي بـ `.run.app`. اختبرها بفتح:
   `https://<your-service>.run.app/api/health`
   ويجب أن ترى `"ok":true`.

## 3. البديل المجاني بدون بطاقة بنكية (Render)
1. افتح `render.com` وسجّل بحساب **GitHub**.
2. اضغط **New +** -> **Blueprint** -> اختر مستودع التطبيق -> **Apply**.
3. بعد اكتمال التشغيل، اختبر `https://<your-service>.onrender.com/api/health`.

## 4. استخراج ملف APK تجريبي
1. افتح المستودع في **GitHub** -> تبويب **Actions** -> **Build AL THURAYA Android APK** -> **Run workflow**.
2. ضع رابط الخادم الحي (الذي ينتهي بـ `.run.app` أو `.onrender.com`) في خانة **`api_origin`**.
3. بعد اكتمال التشغيل افتح صفحة الـ workflow run ونزّل artifact باسم `AL-THURAYA-debug-APK`.
4. يحتوي الـ artifact على APK تجريبي موقّع بمفتاح debug فقط؛ لا يُنشئ هذا workflow نسخة نشر أو AAB.

## 5. تنبيهات مهمة
- لا تشارك مفتاح التوقيع (`.jks`) أو `.env` داخل GitHub أو خارج جهازك.
- ملف `google-services.json` ومفاتيح Firebase والتوقيع المحلية مستثناة من Git. لتفعيل Google Sign-In على الويب، عيّن `VITE_FIREBASE_API_KEY` محلياً في `.env` ولا ترفع قيمته.
- لتفعيل رسائل SMS والمكالمات الصوتية الحقيقية (بدلاً من الوضع التجريبي المجاني Sandbox)، أضف متغيرات Twilio في إعدادات الخادم: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`.
- قاعدة البيانات SQLite تُحفظ في `DATA_DIR` (افتراضياً `./data/thuraya.db`). على Cloud Run يُفضّل ربط وحدة تخزين دائمة عند الإنتاج الفعلي حتى لا تُفقد بيانات المستخدمين عند إعادة تشغيل الحاوية.
