# نشر تطبيق الثريا (AL THURAYA) على السيرفر — الوضع الحالي

## البنية الحالية على السيرفر (cloud.vornixhost.com)

| العنصر | القيمة |
|---|---|
| النطاق | `thuraya.vornixhost.com` (SSL: Let's Encrypt عبر CyberPanel) |
| الخادم الأمامي | OpenLiteSpeed — reverse proxy إلى `127.0.0.1:3310` + WebSocket على `/ws` |
| التطبيق | Node.js (فرع `appjet`) كخدمة systemd باسم **`althuraya`** |
| مجلد التطبيق | `/opt/althuraya/app` |
| ملف البيئة | `/etc/althuraya/althuraya.env` |
| قاعدة البيانات | SQLite محلية: `/var/lib/althuraya/thuraya.db` (الوضع المجاني `free-local`) |
| المرفقات | `/var/lib/althuraya/attachments/` |
| سر الجلسة | يُولَّد تلقائياً في `/var/lib/althuraya/.session_secret` |
| ملف APK | `/var/lib/althuraya/downloads/al-thuraya.apk` — يُقدَّم على `/al-thuraya.apk` |

> ملاحظة: التطبيق يستمع على `0.0.0.0:3310` لكن المنفذ محظور من الإنترنت
> بقواعد firewalld (reject) — الوصول فقط عبر OpenLiteSpeed على 443.

## أوامر مفيدة

```bash
systemctl status althuraya          # حالة الخدمة
journalctl -u althuraya -f          # السجلات
systemctl restart althuraya         # إعادة التشغيل
curl http://127.0.0.1:3310/api/health
curl https://thuraya.vornixhost.com/api/health
```

## تحديث التطبيق لاحقاً

```bash
# 1) ارفع نسخة الكود الجديدة إلى /opt/althuraya/app (بدون node_modules و dist)
# 2) على السيرفر:
cd /opt/althuraya/app
npm ci --no-audit --no-fund
npm run build
chown -R althuraya:althuraya /opt/althuraya/app
systemctl restart althuraya
```

## إعادة بناء APK (توقيع release بنفس المفتاح)

- مفتاح التوقيع: `/root/apkbuild/src/android/app/althuraya-release.jks`
  ⚠️ **احتفظ بنسخة آمنة منه ومن كلمات مروره** — بدونه لا يمكن تحديث التطبيق
  المثبّت لدى المستخدمين (اسم النطاق/التوقيع يجب أن يبقى ثابتاً).
- سكربت البناء السابق: `/root/apkbuild-build.sh` (نفس الخطوات: Java 21 +
  SDK في `/root/apkbuild/android-sdk`).

```bash
cd /opt/althuraya/app
npx cap sync android
# ثم ابنِ بـ gradlew assembleRelease مع خصائص THURAYA_STORE_FILE /
# THURAYA_STORE_PASSWORD / THURAYA_KEY_ALIAS=thuraya / THURAYA_KEY_PASSWORD
cp android/app/build/outputs/apk/release/app-release.apk \
   /var/lib/althuraya/downloads/al-thuraya.apk
```

## تسجيل الدخول بالهاتف (OTP)

- الأولوية الحالية: **TextBee** (SMS عبر شريحة هاتف Android مسجّل) عند توفّر
  `TEXTBEE_API_KEY`، ثم Twilio Verify، ثم **SMS.to**، ثم Infobip، ثم Twilio Messages،
  وأخيراً Sandbox (معطّل في الإنتاج دائماً — خطر أمني، لا تفعّله على السيرفر).
  الهاتف المرسِل يجب أن يبقى متصلاً (تطبيق TextBee يعمل وGateway Enabled).
- متغيرات البيئة في `/etc/althuraya/althuraya.env`:
  ```
  OTP_MODE=production
  TWILIO_ACCOUNT_SID=
  TWILIO_AUTH_TOKEN=
  TEXTBEE_API_KEY=
  TEXTBEE_DEVICE_ID=
  OTP_CHANNEL=sms
  ```
- **TextBee**: `TEXTBEE_API_KEY` + `TEXTBEE_DEVICE_ID` في البيئة (الأولوية له)؛
  حذف `TWILIO_VERIFY_SERVICE_SID` يعطّل Twilio Verify. بدون SMS فعلية لا يُعرف
  الوصول — الـ200 تعني قبول TextBee والإرسال الفعلي من الهاتف.
- **SMS.to** (مسارات يمن بهوية مرسِل مسجّلة لدى Yemen Mobile وMTN): يُفعَّل بوضع
  `SMSTO_API_KEY` + `SMS_TO_SENDER_ID` وحذف سطر `TWILIO_VERIFY_SERVICE_SID` ثم
  `systemctl restart althuraya` (يظهر `smsMode: smsto` في `/api/health`).
  الكود يبقى بمخزّن رموز التطبيق (مهلة إعادة الإرسال 60 ثانية/المحاولات/الانتهاء).
- حسابات Twilio التجريبية لا تُرسل إلا لأرقام موثّقة (خطأ 21608)، ودعم Twilio
  لليمن محدود (لا أرقام طويلة، هوية مرسِل غير محفوظة) — TextBee عبر شريحة محلية هو المسار
  الإنتاجي الحالي لأرقام اليمن.
- أُزيل إرسال واتساب الذاتي (Baileys) نهائياً من الكود والسيرفر.

## تسجيل الدخول بـ Google (غير مفعّل حالياً)

1. أضف النطاق `thuraya.vornixhost.com` في Firebase Console → Authorized domains.
2. قبل البناء أضف `VITE_FIREBASE_API_KEY` إلى بيئة البناء (يُبنى داخل الواجهة).
3. أضف `GOOGLE_WEB_CLIENT_ID` في `/etc/althuraya/althuraya.env`.
4. أعد البناء والتشغيل.

## النسخ الاحتياطي

انسخ مجلد البيانات دورياً (قاعدة البيانات + المرفقات + سر الجلسة):
```bash
tar czf /root/althuraya-data-$(date +%F).tgz -C /var/lib/althuraya .
```
(أُعطّل مؤقتاً مؤقّت `althuraya-backup` القديم لأنه كان خاصاً بـ PostgreSQL.)

## تحديثات 2026-12-29 (مساءً)
- **إصلاح التشفير E2EE:** مفتاح جهاز ثابت (`kp_device_v1`) لا يتغير بتغيّر userId،
  واسترجاع تلقائي للمفاتيح القديمة المحفوظة على الجهاز، وجلب مفتاح الطرف الحالي
  من الخادم قبل كل إرسال عبر `GET /api/users/:userId/public-key`.
- **خادم TURN (coturn)** للمكالمات الصوتية/المرئية: مُثبّت ويعمل على المنفذ 3478
  (ترحيل 40110-40210)، ومُعدّ عبر `TURN_URLS` + `TURN_SECRET` في
  `/etc/althuraya/althuraya.env` (اعتمادات قصيرة العمر 6 ساعات لكل مستخدم).
- **نسخ احتياطي يومي تلقائي:** `althuraya-backup-sqlite.timer` الساعة 03:30 →
  `/var/backups/althuraya-sqlite/data-YYYYMMDD-HHMMSS.tgz` (احتفاظ 14 يوماً).
- النسخة الأقدم من التطبيق محفوظة للاسترجاع في `/opt/althuraya/app.bak`
  (احذفها بعد التأكد من الاستقرار لتوفير ~600MB).
- **Twilio Verify بدل واتساب (مساء 2026-12-29):** أُزيلت خدمة Baileys/واتساب
  نهائياً من الكود والسيرفر، وبات إرسال/فحص رمز الهاتف عبر Twilio Verify
  (`smsMode: twilio-verify` في `/api/health`). النسخة السابقة للاسترجاع في
  `/opt/althuraya/app.prev`.
- ملاحظة: مستودع `pgdg14` على السيرفر يعطي 404 ويكسر dnf — استخدم
  `--disablerepo="pgdg14"` مع أي أمر dnf حتى يُصلَح/يُحذف.
