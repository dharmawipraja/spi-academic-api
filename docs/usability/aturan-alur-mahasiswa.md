# Aturan alur mahasiswa: untuk diperiksa Staf Akademik

Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.

Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.


## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 1 | In house, belum punya tempat OJT dan pembimbing | Ubah status ke Training | Staf Akademik | Ditolak: Training perlu tempat OJT dan dosen pembimbing | | |
| 2 | In house, tempat OJT dan pembimbing sudah diisi | Ubah status ke Training | Staf Akademik | Menjadi Training | | |
| 3 | In house | Ubah status ke Cuti tanpa alasan | Staf Akademik | Ditolak: Cuti perlu alasan | | |
| 4 | In house | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti, alasannya disimpan | | |
| 5 | In house | Ubah status ke Cuti dengan alasan, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya | | |
| 6 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 7 | Training | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi) | | |
| 8 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 9 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 10 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus | | |
| 11 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |
| 12 | Naik program | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Naik program tidak diubah tangan | | |
| 13 | Naik program | Ubah status massal ke Keluar | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 14 | In house | Mulai magang dengan tempat OJT dan pembimbing | Staf Akademik | Menjadi Training dengan tempat OJT dan pembimbing itu | | |
| 15 | Cuti | Mulai magang | Staf Akademik | Dilewati: hanya mahasiswa In house yang mulai magang | | |
| 16 | Naik program | Mulai magang | Staf Akademik | Dilewati: hanya mahasiswa In house yang mulai magang | | |
| 17 | Training, dibimbing dosen ini | Ganti tempat OJT | Dosen pembimbingnya | Tempat OJT berganti | | |
| 18 | Training, dibimbing dosen lain | Ganti tempat OJT | Dosen lain | Tidak berubah: dosen hanya bisa mengubah mahasiswa bimbingannya (halaman dosen memang hanya menampilkan mereka) | | |
| 19 | In house, pembimbingnya sudah diisi | Ganti tempat OJT | Dosen pembimbingnya | Tidak berubah: dosen hanya mengubah mahasiswa Training | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 20 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; menunggu gelombang berikutnya | | |
| 21 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu | | |
| 22 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Ditolak: biaya kuliah harus lunas dulu | | |
| 23 | In house | Unggah laporan akhir | Staf Akademik | Ditolak: hanya mahasiswa Training yang bisa Lulus | | |
| 24 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 25 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 26 | Lulus, Bisa wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah | | |
| 27 | Lulus, Keluar wisuda | Unggah laporan akhir lagi | Staf Akademik | Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah) | | |
| 28 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |

## Batalkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 29 | Lulus, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni | Batalkan lulus | Staf Akademik | ⚠ Kembali Training; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 30 | Lulus, biaya wisuda sudah dicentang | Batalkan lulus | Staf Akademik | Ditolak | | |
| 31 | Lulus, sudah punya status alumni (Landbase) | Batalkan lulus | Staf Akademik | Ditolak | | |
| 32 | Lulus, Wisuda | Batalkan lulus | Staf Akademik | Ditolak: hanya selama Bisa wisuda | | |
| 33 | Lulus D1, sudah lanjut ke D2 | Batalkan lulus | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1 | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 34 | Bisa wisuda | Tandai biaya wisuda sudah dibayar | Staf Akademik | Biaya wisuda tercentang; tetap Bisa wisuda | | |
| 35 | Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas | Tetapkan Wisuda | Staf Akademik | Menjadi Wisuda | | |
| 36 | Bisa wisuda, biaya wisuda belum dibayar | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya wisuda harus dibayar dulu | | |
| 37 | Wisuda | Batalkan Wisuda | Staf Akademik | Kembali Bisa wisuda; biaya wisuda tetap tercentang | | |
| 38 | Bisa wisuda | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 39 | Bisa wisuda, biaya wisuda sudah dibayar, tetapi biaya kuliah ternyata belum lunas (kasir mengoreksi jumlahnya) | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya kuliah harus lunas, tanpa pengecualian | | |
| 40 | Wisuda | Tidak ikut, dengan alasan (mundur setelah ditetapkan) | Staf Akademik | Menjadi Tidak ikut | | |
| 41 | Tidak ikut | Batalkan Tidak ikut | Staf Akademik | Kembali Bisa wisuda | | |
| 42 | Bisa wisuda | Keluarkan dari wisuda, dengan alasan | Staf Akademik | Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi | | |
| 43 | Keluar wisuda | Batalkan keluar wisuda | Staf Akademik | Kembali Bisa wisuda, di tempatnya semula: gelombang yang sama bila masih terbuka; kalau tidak, seperti laporan yang baru diunggah | | |

## Tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 44 | Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung | Tutup gelombang | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 45 | Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda | Tutup gelombang | Staf Akademik | Ditolak: semua harus Wisuda atau Tidak ikut dulu | | |
| 46 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda tetapi biaya kuliahnya belum lunas | Tutup gelombang | Staf Akademik | Ditolak: jumlahnya perlu dikoreksi di kasir, atau batalkan Wisuda-nya dulu | | |
| 47 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda | Tutup gelombang | Staf Akademik | Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni | | |
| 48 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Tutup gelombang | Staf Akademik | Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 49 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 50 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 51 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 52 | Lulus, gelombangnya sudah ditutup | Hapus status alumni | Staf Akademik | ⚠ Ditolak: lulusan gelombang yang ditutup tetap punya status alumni | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 53 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 54 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 55 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 56 | Training | Lanjut program | Staf Akademik | Ditolak: selesaikan atau hentikan magang dulu | | |
| 57 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 58 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 59 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 60 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 61 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 62 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 63 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 64 | Naik program D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 65 | Lulus D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 66 | In house, data pertama (bukan hasil Lanjut program) | Batalkan lanjut program | Staf Akademik | Ditolak: tidak ada yang dibatalkan | | |
| 67 | Naik program D1, data D2 sudah punya kelas kuliah | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 68 | Naik program D1, data D2 sudah punya tempat OJT | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 69 | Naik program D1, data D2 sudah Cuti | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 70 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 71 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 72 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 73 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan kelas kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 74 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 75 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 76 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 77 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 78 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: aktifkan semester dulu | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur paket kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Aktifkan semester · Nonaktifkan semester · Hapus semester · Buat kelas kuliah · Hapus kelas kuliah · Atur dosen kelas kuliah · Atur jadwal kelas kuliah · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Atur tempat OJT dan pembimbing, mulai magang · Ubah status alumni · Lanjut program · Batalkan lanjut program · Unggah laporan akhir (menjadi Lulus) · Batalkan lulus · Tindakan wisuda (bayar, wisuda, tidak ikut) · Keluarkan dari wisuda · Batalkan keluar wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Tutup gelombang wisuda

**Dosen:** Dosen mengubah tempat OJT mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
