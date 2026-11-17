# Staff usability session kit

Three Staf Akademik each try thirteen real tasks on a practice copy of the system while you watch, before version 1 is released. Before that, a one-hour premortem with the same staff. Only staff can show where a screen confuses them or where a rule doesn't match how SPI works. The automated tests can't, because they check the code against our own reading of the rules.

You run the sessions. This kit has the setup, the premortem, the tasks (in Bahasa Indonesia, for participants) and what to watch for.

| Item | Detail |
|---|---|
| People | 3 Staf Akademik who will use the system, one at a time. You lead, and one person takes notes if you can. |
| Time | Premortem 60 min with everyone. Then 45–60 min per participant. |
| Place | This laptop, with the practice copy. Participants use the mouse and keyboard; you sit beside them. |
| Files | In this folder: `laporan-akhir-contoh.pdf` (task 4), `template-mahasiswa.xlsx` (the app's own blank template, for the Excel step below) and `mahasiswa-baru.xlsx` (task 11 fallback). Copy them to the desktop. |
| Excel | This laptop has no Excel. **Before the sessions**, ask one staff member to open `template-mahasiswa.xlsx` in Excel on an SPI computer, fill in the two students below, save it as `mahasiswa-baru-excel.xlsx` and bring it on a USB stick. The payment columns stay empty: payment comes from the fake kasir, which already knows both NIMs. Task 11 imports that file, so it's the first test of a file saved by Excel. Ni Wayan Sukerti: NIM 26HK1005, perempuan, Housekeeping D1, masuk 2026, angkatan 26, kelas A, No HP 081233445501, In house. I Gusti Ngurah Rai: NIM 26HK1006, laki-laki, same, No HP 081233445502. |

## 1. Setup

From the `academic` folder, once before the day:

```sh
cd academic-api && pnpm latihan:reset      # creates academic_latihan with the starting data and checks it
pnpm latihan:api                           # terminal 1: the practice API on :3100
cd ../academic-web && pnpm dev:latihan     # terminal 2: the practice web on :5174
```

- Open http://localhost:5174 and sign in as `peserta1@latihan.local`, `peserta2@…` or `peserta3@…`.
- The password is `LATIHAN_PASSWORD` in `academic-api/src/scripts/latihan.ts`. Type it in for the participant; it's not on the cards.
- `fasilitator@latihan.local` (same password) can also open the audit log, to see afterwards what a participant did.

**Before each participant:** run `pnpm latihan:reset` again, so everyone starts from the same data. The API can keep running. The participant then signs in again.

**What's real and what isn't:**
- Gmail and Sentry are off.
- A laporan or MoU uploaded in the session goes to your real Google Drive, but into the practice folders `Akademik/Latihan-Laporan` and `Akademik/Latihan-MoU`. Batalkan lulus moves the file to the Drive trash. Empty those folders after the sessions if you like.
- The graduates already in the practice data have made-up laporan files, so "Buka di Drive" doesn't open for them. Say so if a participant clicks it.

Every task was done once on 2026-11-14 on a fresh practice copy, through the API the screens use, and worked as described below. On 2026-11-16, after the Mahasiswa pages were redesigned, tasks 1, 3, 6 and 9 to 12 were also clicked through on screen. Tasks 1, 3 and 11 stopped just before their last save, so the practice data stayed as it was. Tasks 4 and 5 (the laporan upload) couldn't be run, because the practice copy's Google Drive access had expired, and tasks 2, 7 and 8 weren't part of that pass. A screen problem is still possible: that's what the sessions are for.

## 2. Premortem (60 min, before the sessions)

With the three participants (and the owner):

1. **5 min.** "Imagine it's three months after the launch. The statuses in the system are wrong and nobody trusts them anymore. What happened?" Everyone writes reasons alone, one per sticky note.
2. **15 min.** Go round the table, one reason each, until none are left. Group similar ones.
3. **25 min.** For the three biggest groups, write the rule each one breaks and two real examples of it, and note any open question. For example: "a student on leave for two semesters: Cuti, or Keluar?"
4. **15 min.** Go through `aturan-alur-mahasiswa.md` together. Staff mark each row Ya or Tidak, with a note where they disagree. A "Tidak" is a rule to discuss with the owner before release.

Send me the notes and the marked document.

## 3. Running a session

Say: "We're testing the system, not you. If something is hard, the system needs to change. Please think aloud: say what you're looking for and what you expect to happen."

- Hand over one card at a time. Don't point at the screen or name a menu. If they ask, answer "What would you try?"
- Help only after about 3 minutes stuck, or if they're about to give up. Note that you helped.
- Don't explain or defend the system during the session. Afterwards, ask:
  - What was the hardest part?
  - What did you expect to happen that didn't?
  - What would you change first?

**For each task, note:**
- Done (yes, with help, or no).
- About how long it took.
- Where they hesitated or went the wrong way first.
- What they said, in their own words.
- Any wrong data saved.

**Severity of each problem:**
- **1:** cosmetic.
- **2:** slowed them down.
- **3:** a mistake they fixed themselves, or they needed help.
- **4:** wrong data saved, or they gave up.

Send me everything at 3 and 4 first.

## 4. Tasks for participants

Cut these out, one card per task, in this order. Tasks 5, 6 and 8 depend on the ones before them.

> **Tugas 1.** Ni Kadek Ayu Suryani baru mendaftar: F&B Service, D1, masuk 2026, angkatan 26, kelas A, NIM 26FBS1009, No HP 0812 3344 5566. Masukkan datanya.

> **Tugas 2.** Ayu Lestari, I Made Wirawan dan Ni Luh Putu Sari mulai magang di Hotel Segara Nusa Dua, dibimbing Ibu Made Sari. Catat.

> **Tugas 3.** Kadek Dewi Anggreni cuti satu semester mulai 1 November 2026 karena sakit. Komang Adi Saputra mengundurkan diri dari SPI. Catat keduanya.

> **Tugas 4.** Rizky Ramadhan sudah menyerahkan laporan akhir yang disetujui (file `laporan-akhir-contoh.pdf` di desktop). Catat bahwa dia lulus.

> **Tugas 4b.** Fajar Nugroho sudah kembali dari hotel dan masih ikut kuliah. Catat.

> **Tugas 5.** Ternyata laporan tadi milik mahasiswa lain, bukan milik Rizky. Perbaiki data Rizky.

> **Tugas 6.** Maria Fransiska juga menyerahkan laporan akhirnya (file yang sama). Catat bahwa dia lulus.

> **Tugas 7.** Di Gelombang Latihan 2026: Yoga Pradana dan Nanda Permata sudah membayar biaya wisuda. Yoga, Agung Prasetya dan Citra Maharani ikut upacara. Nanda tidak ikut karena sudah bekerja, dan akan ikut gelombang berikutnya. Catat semuanya.

> **Tugas 8.** Upacara Gelombang Latihan 2026 sudah selesai. Selesaikan gelombang itu di aplikasi.

> **Tugas 9.** Sari Wulandari (lulusan 2025) bekerja di The Mulia Resort sejak 1 November 2026. Catat.

> **Tugas 10.** Putu Rina Wulandari pindah dari kelas B ke kelas A.

> **Tugas 11.** Dua mahasiswa baru Housekeeping ada di file `mahasiswa-baru-excel.xlsx` di desktop, yang sudah diisi di Excel. Masukkan keduanya ke aplikasi sekaligus. Tunjukkan juga dari mana Anda mengambil format Excel kosongnya.

> **Tugas 12.** Gede Surya Pratama (NIM 26FBS1006) tidak jadi lulus D1; dia langsung melanjutkan ke D2 F&B Service, masuk 2026, angkatan 26, kelas A. Catat. Lalu ternyata keputusan itu salah, dan dia tetap di D1. Kembalikan.

## 5. What each task should end with (for you, not the participant)

| Task | Done when | Watch for |
|---|---|---|
| 1 | 26FBS1009 is in the list with Sisa Rp 15.000.000 (the figures come from the fake kasir, not from them), and her page (Simpan opens it) shows kelas A | On the Tambah page: after they type the NIM, does the name appear from kasir, and do they notice? Do they look for a place to type the amount, and do they find the figures on her page? Whether the kelas list makes sense; whether Angkatan and No HP read as required before they press Simpan; if Simpan finds a problem, whether they use the list at the top of the page |
| 2 | All three are in the Sedang magang list (Training) at Hotel Segara Nusa Dua with Ibu Made Sari | Do they find the Magang page and its Belum magang list, or go through the students' pages one by one? Do they pick all three and fill in Mulai, tempat and pembimbing once? On a student's page, Ubah status perkuliahan doesn't offer Training; it points to Mulai magang on the Magang card |
| 3 | Kadek Dewi is Cuti from 1 Nov 2026 with a reason; Komang is Keluar with a reason | Do they find Ubah status perkuliahan on each student's page, and "Sejak" in that dialog? Do they know Keluar needs a reason? |
| 4 | Rizky is Lulus and Bisa wisuda | Where do they look: Unggah laporan akhir on his page (he is Sedang magang, Training), or the Wisuda page? |
| 4b | Fajar is In house and in the Menunggu laporan list (his magang is Selesai, with a date). Staff then add him to this semester's kelas kuliah on the Kelas Kuliah page | Do they find Selesai magang (Magang page, or the Magang card on his page) rather than Ubah status perkuliahan? Do they remember he needs a kelas kuliah again, and where to add him? Do they understand Menunggu laporan is not a status of its own |
| 5 | Rizky is back in Training, the wisuda record is gone | Do they find "Batalkan lulus…", a small link under the Perkuliahan buttons on his page? Do they understand what it does? |
| 6 | **Refused**: Maria's biaya kuliah isn't lunas | Do they understand the message, and what would they do next? Do they look on the Pembayaran card on her page, and do they understand that the amount is corrected in kasir, not here? |
| 7 | Yoga and Nanda paid; Yoga, Agung, Citra Wisuda; Nanda Tidak ikut with a reason | Ticking several at once; the difference between paid and Wisuda |
| 8 | The gelombang is closed (Selesai); Nanda waits for the next one; all became Alumni | Do they read the summary before confirming? Do they understand closing is final? |
| 9 | Sari is Landbase at The Mulia Resort from 1 Nov 2026 | Do they find Ubah status alumni in the Alumni step of her page? |
| 10 | Putu Rina is in kelas A, with kelas A's kelas kuliah | Do they find Ubah on the Program card of her page? Do they read the note above Simpan program that her kelas kuliah move too? |
| 11 | Both students imported, after the check step; they found the template download | **This is the Excel rehearsal:** the first time a file saved by Excel goes back in. Note any error word for word. If the import fails on it, use `mahasiswa-baru.xlsx` to finish the task, note the failure as severity 4, and keep the Excel file for me. |
| 12 | Gede has a D2 entry, In house, in kelas FBS D2 2026 A, with the same NIM and the same payment figures; his D1 shows Naik program and no kelas. After Batalkan lanjut program, only the D1 entry is left, In house, back in kelas A | Do they find Lanjut program on his page (Naik program is not in the status list)? Do they find "Batalkan lanjut program…", a small link on the D2 tab, and understand that it only works while the new program is untouched? |

## 6. After the sessions

Send me:
- Your notes.
- The marked `aturan-alur-mahasiswa.md`.
- The premortem cards.

I'll sort the problems by severity, fix what's in the system, and bring the rule questions back to you.
