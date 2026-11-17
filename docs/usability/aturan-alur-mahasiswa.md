# Aturan alur mahasiswa: untuk diperiksa Staf Akademik

Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.

Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.


## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 1 | In house | Ubah status ke Training | Staf Akademik | Ditolak: Training dimulai dengan Mulai magang | | |
| 2 | Training | Ubah status ke In house | Staf Akademik | Ditolak: mahasiswa yang kembali dari tempat magang dicatat dengan Selesai magang | | |
| 3 | Training | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti; magangnya berakhir (Berhenti) pada tanggal itu | | |
| 4 | Training | Ubah status massal ke In house | Staf Akademik | Dilewati dan disebut di hasil: Training kembali ke In house lewat Selesai magang | | |
| 5 | In house | Ubah status ke Cuti tanpa alasan | Staf Akademik | Ditolak: Cuti perlu alasan | | |
| 6 | In house | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti, alasannya disimpan | | |
| 7 | In house | Ubah status ke Cuti dengan alasan, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya | | |
| 8 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 9 | Training | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi); magangnya berakhir (Berhenti) | | |
| 10 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 11 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 12 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus | | |
| 13 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |
| 14 | Naik program | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Naik program tidak diubah tangan | | |
| 15 | Naik program | Ubah status massal ke Keluar | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 16 | In house | Mulai magang dengan tempat OJT dan pembimbing | Staf Akademik | Menjadi Training sejak hari Mulai, dengan magang yang berjalan di tempat OJT dan dengan pembimbing itu | | |
| 17 | Cuti | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 18 | Naik program | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 19 | Training | Selesai magang | Staf Akademik | Menjadi In house pada hari itu; magangnya Selesai dan menunggu laporan; kelas dan kelas kuliah tidak berubah | | |
| 20 | In house | Selesai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa Training yang selesai magang | | |
| 21 | Sudah selesai magang (In house) | Selesai magang | Staf Akademik | Dilewati dan disebut di hasil: magangnya sudah selesai | | |
| 22 | Sudah selesai magang (In house) | Mulai magang | Staf Akademik | Menjadi Training lagi dengan magang baru; magang yang selesai tetap tercatat | | |
| 23 | Training | Pindah tempat ke Hotel B | Staf Akademik | Tetap Training dan magang yang sama; tempat baru dari hari itu | | |
| 24 | Training | Pindah tempat bertanggal sebelum Mulai | Staf Akademik | Dilewati dan disebut di hasil: tanggal pindah harus setelah awal tempat sekarang | | |
| 25 | Training sudah pindah ke Hotel B | Pindah tempat ke Hotel B | Staf Akademik | Dilewati dan disebut di hasil: sudah di tempat itu | | |
| 26 | Training sudah pindah ke Hotel B | Selesai magang bertanggal sebelum pindah | Staf Akademik | Dilewati dan disebut di hasil: magang tidak bisa berakhir sebelum tempat sekarang dimulai | | |
| 27 | Training sudah pindah ke Hotel B | Selesai magang | Staf Akademik | Menjadi In house; magangnya Selesai di tempat terakhir dengan kedua tempat tercatat | | |
| 28 | Training | Ganti pembimbing | Staf Akademik | Magang yang berjalan memakai pembimbing baru; tempat dan status tetap | | |
| 29 | In house | Ganti pembimbing | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa Training | | |
| 30 | Training | Ganti pembimbing ke dosen pembimbingnya sendiri | Staf Akademik | Tidak berubah dan tidak dihitung: dosen itu sudah pembimbingnya | | |
| 31 | Training, dibimbing dosen ini | Pindah tempat | Dosen pembimbingnya | Tetap Training; tempat OJT berganti dari hari itu | | |
| 32 | Training, dibimbing dosen lain | Pindah tempat | Dosen lain | Tidak berubah dan tidak menyebut mahasiswanya: dosen hanya bisa memindahkan mahasiswa bimbingannya | | |
| 33 | In house yang magangnya sudah selesai, pembimbing terakhirnya dosen ini | Pindah tempat | Dosen pembimbingnya | Tidak berubah: dosen hanya memindahkan mahasiswa Training | | |
| 34 | Training | Batalkan mulai magang | Staf Akademik | Magangnya dihapus; kembali In house dengan tanggal sejak sebelum Mulai | | |
| 35 | Training sudah pindah ke Hotel B | Batalkan pindah | Staf Akademik | Tempat terbarunya dihapus; tetap Training di tempat sebelumnya | | |
| 36 | Sudah selesai magang (In house) | Batalkan selesai magang | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang | | |
| 37 | Cuti, dan Cuti itu menghentikan magangnya | Batalkan berhenti magang | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang, alasan cuti dihapus | | |
| 38 | Sudah selesai magang (In house), lalu dosen pembimbingnya dinonaktifkan | Batalkan selesai magang | Staf Akademik | Dilewati dan disebut di hasil: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif; mahasiswa lain yang dipilih tetap dibatalkan | | |
| 39 | Sudah selesai magang (In house) | Batalkan mulai magang (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah magang terakhirnya sudah bukan Mulai | | |
| 40 | Lulus | Batalkan selesai magang | Staf Akademik | Dilewati dan disebut di hasil: magang mahasiswa Lulus tidak dibatalkan; jalan kembalinya Batalkan lulus | | |
| 41 | Lulus setelah selesai magang (In house) | Batalkan selesai magang (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diunggah; jalan kembalinya Batalkan lulus | | |
| 42 | Sudah selesai magang, lalu Lanjut program | Batalkan selesai magang (data lama) | Staf Akademik | Dilewati dan disebut di hasil: program berikutnya sudah dimulai | | |
| 43 | Training | Perbaiki tempat OJT | Staf Akademik | Tempat OJT diganti di catatan yang sama, tanpa baris riwayat baru; status tetap | | |
| 44 | Lulus | Perbaiki tempat OJT | Staf Akademik | Ditolak: magang mahasiswa yang sudah Lulus tidak diubah lagi | | |
| 45 | Training sudah pindah ke Hotel B | Perbaiki tempat pertama menjadi Hotel B | Staf Akademik | Ditolak: dua tempat yang berurutan tidak boleh sama | | |
| 46 | Sudah selesai magang (In house) | Perbaiki pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Pembimbing diganti di catatan yang sama: magang yang sudah berakhir boleh mencatat dosen yang kini tidak aktif | | |
| 47 | Training | Perbaiki pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Ditolak: magang yang masih berjalan perlu dosen aktif | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 48 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; magangnya Selesai pada hari itu; menunggu gelombang berikutnya | | |
| 49 | Sudah selesai magang (In house), biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; magangnya tetap Selesai seperti dicatat | | |
| 50 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu | | |
| 51 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Ditolak: biaya kuliah harus lunas dulu | | |
| 52 | In house, belum pernah magang | Unggah laporan akhir | Staf Akademik | Ditolak: belum magang; mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Selesai magang | | |
| 53 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 54 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 55 | Lulus, Bisa wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah | | |
| 56 | Lulus, Keluar wisuda | Unggah laporan akhir lagi | Staf Akademik | Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah) | | |
| 57 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |

## Batalkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 58 | Lulus dari Training, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni | Batalkan lulus | Staf Akademik | Kembali Training dengan tanggal sejaknya semula; magang yang diselesaikan laporan dibuka lagi; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 59 | Lulus setelah selesai magang (In house), Bisa wisuda, biaya wisuda belum dicentang | Batalkan lulus | Staf Akademik | Kembali In house dengan tanggal sejaknya semula; magangnya tetap Selesai; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 60 | Lulus, biaya wisuda sudah dicentang | Batalkan lulus | Staf Akademik | Ditolak | | |
| 61 | Lulus, sudah punya status alumni (Landbase) | Batalkan lulus | Staf Akademik | Ditolak | | |
| 62 | Lulus, Wisuda | Batalkan lulus | Staf Akademik | Ditolak: hanya selama Bisa wisuda | | |
| 63 | Lulus D1, sudah lanjut ke D2 | Batalkan lulus | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1 | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 64 | Bisa wisuda | Tandai biaya wisuda sudah dibayar | Staf Akademik | Biaya wisuda tercentang; tetap Bisa wisuda | | |
| 65 | Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas | Tetapkan Wisuda | Staf Akademik | Menjadi Wisuda | | |
| 66 | Bisa wisuda, biaya wisuda belum dibayar | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya wisuda harus dibayar dulu | | |
| 67 | Wisuda | Batalkan Wisuda | Staf Akademik | Kembali Bisa wisuda; biaya wisuda tetap tercentang | | |
| 68 | Bisa wisuda | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 69 | Bisa wisuda, biaya wisuda sudah dibayar, tetapi biaya kuliah ternyata belum lunas (kasir mengoreksi jumlahnya) | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya kuliah harus lunas, tanpa pengecualian | | |
| 70 | Wisuda | Tidak ikut, dengan alasan (mundur setelah ditetapkan) | Staf Akademik | Menjadi Tidak ikut | | |
| 71 | Tidak ikut | Batalkan Tidak ikut | Staf Akademik | Kembali Bisa wisuda | | |
| 72 | Bisa wisuda | Keluarkan dari wisuda, dengan alasan | Staf Akademik | Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi | | |
| 73 | Keluar wisuda | Batalkan keluar wisuda | Staf Akademik | Kembali Bisa wisuda, di tempatnya semula: gelombang yang sama bila masih terbuka; kalau tidak, seperti laporan yang baru diunggah | | |

## Tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 74 | Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung | Tutup gelombang | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 75 | Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda | Tutup gelombang | Staf Akademik | Ditolak: semua harus Wisuda atau Tidak ikut dulu | | |
| 76 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda tetapi biaya kuliahnya belum lunas | Tutup gelombang | Staf Akademik | Ditolak: jumlahnya perlu dikoreksi di kasir, atau batalkan Wisuda-nya dulu | | |
| 77 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda | Tutup gelombang | Staf Akademik | Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni | | |
| 78 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Tutup gelombang | Staf Akademik | Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 79 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 80 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 81 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 82 | Lulus, gelombangnya sudah ditutup | Hapus status alumni | Staf Akademik | ⚠ Ditolak: lulusan gelombang yang ditutup tetap punya status alumni | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 83 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 84 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 85 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 86 | Training | Lanjut program | Staf Akademik | Ditolak: catat Selesai magang dulu | | |
| 87 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 88 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 89 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 90 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 91 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 92 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 93 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 94 | Naik program D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 95 | Lulus D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 96 | In house, data pertama (bukan hasil Lanjut program) | Batalkan lanjut program | Staf Akademik | Ditolak: tidak ada yang dibatalkan | | |
| 97 | Naik program D1, data D2 sudah punya kelas kuliah | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 98 | Naik program D1, data D2 sudah mulai magang | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 99 | Naik program D1, data D2 sudah Cuti | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 100 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 101 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 102 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 103 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan kelas kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 104 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 105 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 106 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 107 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 108 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: aktifkan semester dulu | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur paket kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Aktifkan semester · Nonaktifkan semester · Hapus semester · Buat kelas kuliah · Hapus kelas kuliah · Atur dosen kelas kuliah · Atur jadwal kelas kuliah · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Ubah status alumni · Lanjut program · Batalkan lanjut program · Mulai magang · Selesai magang · Pindah tempat magang · Ganti dosen pembimbing · Batalkan langkah magang terakhir · Perbaiki data magang · Unggah laporan akhir (menjadi Lulus) · Batalkan lulus · Tindakan wisuda (bayar, wisuda, tidak ikut) · Keluarkan dari wisuda · Batalkan keluar wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Tutup gelombang wisuda

**Dosen:** Dosen memindahkan tempat magang mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
