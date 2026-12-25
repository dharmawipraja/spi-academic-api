# Staff usability session kit

Three Staf Akademik each try seventeen real tasks on a practice copy of the system while you watch, before version 1 is released. Before that, a one-hour premortem with the same staff. Only staff can show where a screen confuses them or where a rule doesn't match how SPI works. The automated tests can't, because they check the code against our own reading of the rules.

You run the sessions. This kit has the setup, the premortem, the tasks (in Bahasa Indonesia, for participants) and what to watch for.

The practice copy runs in whatever semester it is on the day you reset it. `pnpm latihan:reset` writes this kit, filled in for that day, to `academic-api/.tmp/latihan/kit.md`: read that one and cut the cards from it. In `docs/usability/kit.md`, the words that change with the day are in curly braces.

| Item | Detail |
|---|---|
| People | 3 Staf Akademik who will use the system, one at a time. You lead, and one person takes notes if you can. |
| Time | Premortem 60 min with everyone. Then 60–75 min per participant. |
| Place | This laptop, with the practice copy. Participants use the mouse and keyboard; you sit beside them. |
| Files | In `docs/usability`: `laporan-akhir-contoh.pdf` (task 4). In `.tmp/latihan`, written by the reset: `template-mahasiswa.xlsx` (the app's own blank template, for the Excel step below) and `mahasiswa-baru.xlsx` (task 11 fallback). Copy them to the desktop. |
| Excel | This laptop has no Excel. **Before the sessions**, ask one staff member to open `template-mahasiswa.xlsx` in Excel on an SPI computer, fill in the two students below, save it as `mahasiswa-baru-excel.xlsx` and bring it on a USB stick. The payment columns stay empty: payment comes from the fake kasir, which already knows both NIMs. Task 11 imports that file, so it's the first test of a file saved by Excel. Ni Wayan Sukerti: NIM 26HK1005, perempuan, born in Gianyar on 2008-03-14, Housekeeping D1, masuk {masuk}, angkatan {angkatan}, kelas {hk_a}, No HP 081233445501, In house. I Gusti Ngurah Rai: NIM 26HK1006, laki-laki, born in Badung on 2007-11-02, the rest the same, No HP 081233445502. |

## 1. Setup

From the `academic` folder, once before the day:

```sh
cd academic-api && pnpm latihan:reset      # creates academic_latihan with the starting data, checks it, and writes .tmp/latihan
pnpm latihan:api                           # terminal 1: the practice API on :3100
cd ../academic-web && pnpm dev:latihan     # terminal 2: the practice web on :5174
```

- If your normal `pnpm dev` is running in `academic-web`, stop it first. Vite allows one dev server per folder, so `pnpm dev:latihan` stops with "Found another Vite dev process for this project".
- Open http://localhost:5174 and sign in as `peserta1@latihan.local`, `peserta2@…` or `peserta3@…`.
- The password is `LATIHAN_PASSWORD` in `academic-api/src/scripts/latihan.ts`. Type it in for the participant; it's not on the cards.
- `fasilitator@latihan.local` (same password) can also open the audit log, to see afterwards what a participant did.

**Before each participant:** run `pnpm latihan:reset` again, so everyone starts from the same data. The API can keep running. The participant then signs in again.

**What's real and what isn't:**
- Gmail and Sentry are off.
- A laporan or MoU uploaded in the session goes to your real Google Drive, but into the practice folders `Akademik/Latihan-Laporan` and `Akademik/Latihan-MoU`. Urungkan unggah laporan moves the file to the Drive trash. Empty those folders after the sessions if you like.
- Check Drive before the day. On 2026-11-18 the practice copy could not reach Google Drive because its sign-in had expired. The upload stops with "Google Drive tidak bisa dihubungi. Coba lagi sebentar lagi, atau hubungi admin." and nothing is saved. Tasks 4, 5 and 6 need Drive, so sign in again first.
- The practice data has 30 Mitra, so the Tempat magang picker has a long list to scroll and search.
- The graduates already in the practice data have made-up laporan files, so Unduh laporan akhir fails for them. Say so if a participant clicks it.

Magang and Wisuda were rebuilt on 2026-11-18, so the tasks below were rewritten for the new screens. Here is what has been run.
- Run in a browser on the practice copy on 2026-11-18: tasks 2, 4b, 7 and 8, and the refusal in task 6 (Luluskan on a student who owes biaya kuliah, tried on Wulan Sari, who is already in Menunggu lunas).
- On 2026-11-28 the upload stopped making Lulus. Since 2026-12-05 the magang has no nilai of its own: Luluskan needs the nilai ujian laporan magang, the average of three dosen (the Pembimbing, Penguji 1 and Penguji 2), above 0. Rizky and Maria are D1, and D1 has no tugas akhir. Tasks 4, 5 and 6 were rewritten for this on 2026-12-13 and haven't been run since.
- Not run on the practice copy yet:
  - tasks 4, 5 and the upload in task 6, because Google Drive was unreachable (see above);
  - tasks 1, 3 and 9 to 12, which were not re-run on the practice copy after the rebuild. They were last clicked through on 2026-11-16, before it, and tasks 3 and 12 have changed since (status periods, "Urungkan lanjut program").
- Tasks 13 to 16 were rewritten on 2026-11-21 for Siapkan semester. Their starting data is checked by every `pnpm latihan:reset`, and the end states below were checked against that data by reading it. They were clicked through on the practice copy on 2026-11-21 (task 13 up to Isi dengan dosen, plus Mulai semester and the closed Ganjil page; tasks 14, 15 and 16 in full), and the end states below matched.
- A screen problem is still possible: that's what the sessions are for.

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

Cut these out, one card per task, in this order. Task 5 needs task 4, and task 8 needs task 7. Task 6 stands alone.

> **Tugas 1.** Ni Kadek Ayu Suryani baru mendaftar: lahir di Denpasar 12 Maret 2008, F&B Service, D1, masuk {masuk}, angkatan {angkatan}, kelas {fbs_a}, NIM 26FBS1009, No HP 0812 3344 5566. Masukkan datanya.

> **Tugas 2.** Ayu Lestari, I Made Wirawan dan Ni Luh Putu Sari mulai magang di Hotel Segara Nusa Dua, dibimbing Ibu Made Sari, sejak hari ini. Catat.

> **Tugas 3.** Kadek Dewi Anggreni cuti satu semester mulai {sejak} karena sakit. Komang Adi Saputra mengundurkan diri dari SPI. Catat keduanya.

> **Tugas 4.** Rizky Ramadhan sudah menyerahkan laporan akhir (file `laporan-akhir-contoh.pdf` di desktop) dan sudah ujian laporan. Pembimbingnya Ibu Made Sari, penguji 1 Bapak Ketut Arya, penguji 2 Ibu Ni Luh Dewi. Nilai dari lembar penilaian ketiga dosen ada di bawah. Catat semuanya, lalu luluskan dia.
>
> | Dosen | Nilai |
> |---|---|
> | Ibu Made Sari (pembimbing) | Kesesuaian format 85, Keaktifan bimbingan 80, Ketepatan waktu 80 |
> | Bapak Ketut Arya (penguji 1) | Pendahuluan 80, Konsep dan landasan teori 75, Pembahasan, kesimpulan & saran 80, Cara presentasi 85, Penguasaan materi 80 |
> | Ibu Ni Luh Dewi (penguji 2) | Pendahuluan 75, Konsep dan landasan teori 80, Pembahasan, kesimpulan & saran 80, Cara presentasi 80, Penguasaan materi 85 |

> **Tugas 4b.** Fajar Nugroho sudah kembali dari tempat magangnya dan masih ikut kuliah. Catat.

> **Tugas 5.** Ternyata laporan tadi milik mahasiswa lain, bukan milik Rizky, dan nilainya juga bukan nilai Rizky. Kembalikan data Rizky seperti sebelum laporan diunggah.

> **Tugas 6.** Maria Fransiska juga menyerahkan laporan akhirnya (file yang sama) dan sudah ujian laporan, dengan ketiga dosen yang sama. Catat laporan dan nilainya, lalu luluskan dia.
>
> | Dosen | Nilai |
> |---|---|
> | Ibu Made Sari (pembimbing) | Kesesuaian format 75, Keaktifan bimbingan 80, Ketepatan waktu 70 |
> | Bapak Ketut Arya (penguji 1) | Pendahuluan 80, Konsep dan landasan teori 80, Pembahasan, kesimpulan & saran 75, Cara presentasi 75, Penguasaan materi 80 |
> | Ibu Ni Luh Dewi (penguji 2) | Pendahuluan 70, Konsep dan landasan teori 75, Pembahasan, kesimpulan & saran 80, Cara presentasi 80, Penguasaan materi 75 |

> **Tugas 7.** Di {gelombang}: Yoga Pradana dan Nanda Permata sudah membayar biaya wisuda. Nanda tidak ikut karena sudah bekerja, dan akan ikut gelombang wisuda berikutnya. Catat keduanya.

> **Tugas 8.** Upacara {gelombang} sudah selesai. Yang datang: Yoga Pradana, Agung Prasetya dan Citra Maharani. Catat kehadirannya dan tutup gelombang itu.

> **Tugas 9.** Sari Wulandari (lulusan {lulusan}) bekerja di The Mulia Resort sejak {sejak}. Catat.

> **Tugas 10.** Putu Rina Wulandari pindah dari kelas {fbs_b} ke kelas {fbs_a}.

> **Tugas 11.** Dua mahasiswa baru Housekeeping ada di file `mahasiswa-baru-excel.xlsx` di desktop, yang sudah diisi di Excel. Masukkan keduanya ke aplikasi sekaligus. Tunjukkan juga dari mana Anda mengambil format Excel kosongnya.

> **Tugas 12.** Gede Surya Pratama (NIM {nim_gede}) tidak jadi lulus D1; dia langsung melanjutkan ke D2 F&B Service, masuk {masuk}, angkatan {angkatan}, kelas {fbs_a}. Catat. Lalu ternyata keputusan itu salah, dan dia tetap di D1. Kembalikan.

The last four are about the semester and its kelas kuliah (the timetable side). Run them last and in order. Tutup semester (needed before Mulai semester) in Tugas 13 closes {semester} for good on that copy, and tasks 14 to 16 use that semester. If a participant tries it, stop them at the confirm dialog (press Batal) and note that they tried. Mulai semester is only on the Siapkan page (step 4), not in the Semester list. In Tugas 13, Buat kelas kuliah makes the classes of all three kelas that can get them ({fbs_a}, {fbs_b} and {fbp_a}), not only the two on the card; the participant fills in only the six on the card. Only the one D2 student in each of those kelas takes {berikutnya_singkat}'s classes: semester 2 is magang for D1, so the D1 students and the all-D1 kelas get none (SPI, 2026-12-01).

> **Tugas 13.** Semester {semester} masih berjalan. Siapkan semester berikutnya, {berikutnya}, untuk kelas {fbs_a} dan {fbp_a} saja. Buat kelas kuliahnya, lalu isi dosen dan jadwalnya sesuai tabel di bawah. Jangan mulai semesternya dulu.
>
> | Kelas | Mata kuliah | Dosen | Hari dan jam | Ruang |
> |---|---|---|---|---|
> | {fbs_a} | Dasar Food & Beverage | Ibu Ni Luh Dewi | Senin 08.00–10.00 | Mock-up Restaurant |
> | {fbs_a} | Restaurant Service | Bapak Ketut Arya | Selasa 08.00–10.00 | Ruang 101 |
> | {fbs_a} | Bahasa Inggris Hotel II | Ibu Made Sari | Rabu 10.00–12.00 | Ruang 102 |
> | {fbp_a} | Dasar Food & Beverage | Ibu Ni Luh Dewi | Kamis 13.00–15.00 | Main Kitchen |
> | {fbp_a} | Restaurant Service | Ibu Ni Luh Dewi | Senin 08.00–10.00 | Main Kitchen |
> | {fbp_a} | Bahasa Inggris Hotel II | Bapak Ketut Arya | Jumat 10.00–12.00 | Ruang 102 |

> **Tugas 14.** Kelas kuliah Dasar Food & Beverage untuk kelas {fbs_b} di semester yang sedang berjalan belum punya dosen dan jadwal. Dosennya Ibu Ni Luh Dewi, setiap Rabu pukul 08.00 sampai 12.00 di Mock-up Restaurant. Atur.

> **Tugas 15.** Kelas kuliah Bahasa Inggris Hotel untuk kelas {hk_a} ternyata dibuat karena keliru: kelas itu tidak mengambilnya semester ini. Batalkan. Lalu ternyata keputusan itu salah, dan kelas itu tetap mengambilnya. Kembalikan seperti semula.

> **Tugas 16.** Seorang dosen bertanya: kelas {fbp_a} kuliah apa saja pada hari Kamis, pukul berapa, dan di ruang mana? Cari jawabannya di aplikasi.

## 5. What each task should end with (for you, not the participant)

| Task | Done when | Watch for |
|---|---|---|
| 1 | 26FBS1009 is in the list with Sisa Rp 15.000.000 (the figures come from the fake kasir, not from them), and her page (Simpan opens it) shows kelas A | On the Tambah page: after they type the NIM, does the name appear from kasir, and do they notice? Do they look for a place to type the amount, and do they find the figures on her page? Whether the kelas list makes sense; whether Angkatan and No HP read as required before they press Simpan; if Simpan finds a problem, whether they use the list at the top of the page |
| 2 | All three are in the Sedang magang list (status Magang) at Hotel Segara Nusa Dua with Ibu Made Sari, Mulai today. The toast says "3 mahasiswa mulai magang" with Urungkan | Do they find the Magang page and its Belum magang list, or go through the students' pages one by one? Do they tick all three and fill in Tempat magang, Dosen pembimbing and Mulai once? In the Tempat magang picker: do they scroll or type to search (30 Mitra), and does the first click after choosing work? On a student's page, Ubah status perkuliahan doesn't offer Training; it points to Mulai magang on the Magang card |
| 3 | Kadek Dewi is Cuti from {sejak} with a reason; Komang is Keluar with a reason | Do they find Ubah status perkuliahan on each student's page, and "Sejak" in that dialog? Do they know Keluar needs a reason? |
| 4 | Rizky is Lulus and in Menunggu gelombang wisuda berikutnya (his laporan came after Pendaftaran tutup). On the way: the upload leaves him In house in the Laporan diterima list, not Lulus; Isi nilai shows the ujian laporan magang with Ibu Made Sari as Pembimbing (she is his dosen pembimbing, so she is already there), Bapak Ketut Arya as Penguji 1 and Ibu Ni Luh Dewi as Penguji 2, their results 82, 80 and 80, and the nilai 80.67 (3 dari 3 dosen); Luluskan makes him Lulus. *Rewritten on 2026-12-13 for the three dosen; not run on the practice copy yet.* | Where do they look: Unggah laporan akhir on the Magang page (his row's menu, he is Sedang magang), his own page, or the Wisuda page? Do they leave Tanggal kembali empty, and do they understand it means today? Do they expect the upload to make him Lulus, and what do they do when it doesn't? Do they find Isi nilai? Do they pick and save Penguji 1 and 2 before typing their nilai ("Simpan dosennya dulu, lalu isi nilainya"), and press Simpan on each dosen's row, or expect one Simpan for all? Do they find Luluskan afterwards? |
| 4b | Fajar is In house and in the Menunggu laporan list (Kembali today, Biaya kuliah Lunas). The Kembali dialog told them a student with a kelas goes straight back into that kelas's kelas kuliah this semester (in this practice data his kelas has none, so his page lists none) | Do they find Kembali dari tempat magang in the row's menu rather than Ubah status perkuliahan? Do they read the dialog's line about mata kuliah, and trust it, or go looking for a way to add him? Do they understand Menunggu laporan is a list, not a status |
| 5 | Rizky is back in status Magang, his ujian laporan has no nilai, his laporan is in the Drive trash and his wisuda record is gone. Penguji 1 and 2 may still be picked with no nilai; that's fine, the undo leaves them. It takes three steps, in this order: Urungkan lulus, empty the three dosen's nilai, then Urungkan unggah laporan; each refusal names the step before it. *Not run on the practice copy: needs task 4, which needs Drive.* | Do they find Urungkan lulus, and then "Urungkan unggah laporan…", a small link under the Perkuliahan buttons on his page? When Urungkan unggah laporan is refused because of the nilai, do they understand they must empty the nilai of all three dosen first, and do they find how? Do they read what each step does before confirming? |
| 6 | The laporan is accepted and the three dosen's nilai are saved (results 75, 78 and 76, nilai 76.33), and Maria is not Lulus: she stays In house in the Laporan diterima list with "sisa Rp 5.000.000". Luluskan is then refused with "Biaya kuliah belum lunas (sisa Rp 5.000.000). Luluskan setelah kasir mencatat lunas." *The refusal was run on the practice copy on 2026-11-18 (on Wulan Sari, who also has the three dosen's nilai); the upload was not, because Drive was unreachable.* | Do they find Luluskan (Laporan diterima list, or the Magang card on her page)? Do they understand the message, and what would they do next? Do they understand that the amount is corrected in kasir, not here? |
| 7 | Yoga and Nanda are marked paid: the toast says "Biaya wisuda 2 mahasiswa ditandai sudah dibayar" with Urungkan. Nanda is Tidak ikut with the reason, and the bar then offers "Ikutkan gelombang ini" | Ticking several at once; the confirm names both students. Do they find Tidak ikut and write a reason, or press the button with the box empty? The toast covers the right part of the bar for a few seconds. Do they wait, or get stuck? |
| 8 | On the attendance page, Agung and Citra start ticked (Terdaftar). Yoga starts unticked with "dicatat bayar setelah upacara", because his payment was noted after the ceremony. Dimas can't be ticked ("Biaya kuliah belum lunas… Menjadi Tidak ikut"). After ticking Yoga the counts read Hadir 3. The confirm says: "3 diwisuda. Tidak hadir: Sinta Dewi (1). 4 menunggu gelombang wisuda berikutnya. 7 menjadi Alumni: 6 yang lulus di gelombang ini, hadir atau tidak, dan 1 yang Batal wisuda." After closing, the gelombang shows Selesai with Diwisuda 3, Tidak hadir 1, Tidak ikut 3, and Koreksi kehadiran beside each student except Nanda and Eka | Do they notice Yoga is unticked and tick him? Do they find Catat kehadiran dan tutup on the gelombang's banner? Do they read the confirm before pressing? Do they understand closing is final except for Koreksi kehadiran, one student at a time? |
| 9 | Sari is Landbase at The Mulia Resort from {sejak} | Do they find Ubah status alumni in the Alumni step of her page? |
| 10 | Putu Rina is in kelas A, with kelas A's kelas kuliah | Do they find Ubah on the Program card of her page, or Tambah mahasiswa on kelas A's Mahasiswa tab (which asks them to confirm the move)? Do they read the note that her kelas kuliah move too? |
| 11 | Both students imported, after the check step; they found the template download | **This is the Excel rehearsal:** the first time a file saved by Excel goes back in. Note any error word for word. If the import fails on it, use `mahasiswa-baru.xlsx` to finish the task, note the failure as severity 4, and keep the Excel file for me. |
| 12 | Gede has a D2 entry, In house, in kelas {fbs_a} (Lanjut program keeps his kelas unless changed: a kelas mixes D1, D2 and D3 since 2026-11-27; {fbs_a_d2} is also fine), with the same NIM and the same payment figures; his D1 shows Naik program and no kelas. After Urungkan lanjut program, only the D1 entry is left, In house, back in kelas A | Do they find Lanjut program on his page (Naik program is not in the status list)? Do they find "Urungkan lanjut program…", a small link on the D2 tab, and understand that it only works while the new program is untouched? |
| 13 | {berikutnya} exists, **not started**, dates {tanggal_berikutnya} (filled in), and {semester} is still running. Buat kelas kuliah made 9 kelas kuliah (3 each for {fbs_a}, {fbs_b} and {fbp_a}, each with its kelas's one D2 student). The six classes on the card have exactly the dosen and jadwal in the table, so FBS A and FBP A have all three of their kelas kuliah set. Both Ibu Ni Luh Dewi classes on Senin 08.00–10.00 (FBS A Dasar Food & Beverage, FBP A Restaurant Service) show the orange card line "Bentrok: dosen Ibu Ni Luh Dewi" (the full reason is in the tooltip and in the panel), and whichever was saved second still saved. The Siapkan page is not complete, and that is expected (it has four steps): step 1 Buat kelas kuliah is done (the three HK kelas and {fbs_lama} are all D1 and read "Semester magang, tanpa kelas kuliah"; {fbs_lama_d3}, with one D3 student, reads "Semester tugas akhir, tanpa kelas kuliah"); steps 2 and 3 (dosen, jadwal) stay open for FBS B's three classes; step 4 Mulai semester was not pressed. The Semester list shows {berikutnya} as "Disiapkan" | Do they find the main button "Siapkan {berikutnya}" on the Semester page and follow the steps from the top (the current step opens with its button)? Do they use "Isi dosen otomatis", and do they read its toast (3 filled, 6 with no dosen yet) and check the result? In the grid, do they click an empty box and find Lama, and what do they do with the orange clash (keep it, as the card says, or change the time)? If they try Mulai semester, stop them at the dialog, press Batal and note it |
| 14 | FBS B's Dasar Food & Beverage ({semester_singkat}) has Ibu Ni Luh Dewi and Rabu 08.00–12.00 at Mock-up Restaurant. The jadwal editor warned it clashes with FBS A's class (same dosen, same room, same morning); saving still worked | Do they find the kelas on the Kelas page, then Ubah, Ganti dosen and Ubah jadwal, or look in Kelas kuliah & jadwal or Semester first? Do they notice the orange clash warning, and what do they do: save anyway, change the time, or ask? Either is fine; we want to know if the warning reads clearly. Do they realise the dosen is saved as soon as they pick her, while the jadwal needs Simpan ("Belum disimpan")? Do they pick {semester_singkat}, not {berikutnya_singkat}, if the term picker is in the way? |
| 15 | HK A's Bahasa Inggris Hotel is back, not cancelled, with Siti, Andi and Dewi (Bagus is Cuti, so he isn't in it), and its dosen (Bapak Ketut Arya) and jadwal (Selasa 13.00–15.00, Ruang 102) are as before | Do they find Ubah, then Batalkan kelas kuliah ini on the Kelas kuliah tab, and read that Buat kelas kuliah won't make it again? Afterwards, do they find Pulihkan in the same Ubah menu, or look for a way to make the kelas kuliah again? |
| 16 | They answer: Pengantar Hospitality 08.00–10.00 and Bahasa Inggris Hotel 10.00–12.00, both in Ruang 102 | Do they use the Jadwal mingguan tab on the Kelas page (the usual week), the Kalender on the Kelas kuliah & jadwal page (real dates, opens on this week; do they click the kelas, and do they notice the week buttons and dates), filter the Daftar by kelas, or open each kelas kuliah? How long does it take? The practice semester has no one-off changes, so this week's Kamis and the usual Kamis give the same answer |

## 6. After the sessions

Send me:
- Your notes.
- The marked `aturan-alur-mahasiswa.md`.
- The premortem cards.

I'll sort the problems by severity, fix what's in the system, and bring the rule questions back to you.
