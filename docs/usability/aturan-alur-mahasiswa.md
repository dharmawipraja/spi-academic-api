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
| 5 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 6 | Training | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi) | | |
| 7 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 8 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 9 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus | | |
| 10 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 11 | In house | Mulai magang dengan tempat OJT dan pembimbing | Staf Akademik | Menjadi Training dengan tempat OJT dan pembimbing itu | | |
| 12 | Cuti | Mulai magang | Staf Akademik | Dilewati: hanya mahasiswa In house yang mulai magang | | |
| 13 | Training, dibimbing dosen ini | Ganti tempat OJT | Dosen pembimbingnya | Tempat OJT berganti | | |
| 14 | Training, dibimbing dosen lain | Ganti tempat OJT | Dosen lain | Tidak berubah: dosen hanya bisa mengubah mahasiswa bimbingannya (halaman dosen memang hanya menampilkan mereka) | | |
| 15 | In house, pembimbingnya sudah diisi | Ganti tempat OJT | Dosen pembimbingnya | Tidak berubah: dosen hanya mengubah mahasiswa Training | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 16 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; menunggu gelombang berikutnya | | |
| 17 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu | | |
| 18 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Ditolak: biaya kuliah harus lunas dulu | | |
| 19 | In house | Unggah laporan akhir | Staf Akademik | Ditolak: hanya mahasiswa Training yang bisa Lulus | | |
| 20 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 21 | Lulus, Bisa wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah | | |
| 22 | Lulus, Keluar wisuda | Unggah laporan akhir lagi | Staf Akademik | Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah) | | |
| 23 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |

## Batalkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 24 | Lulus, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni | Batalkan lulus | Staf Akademik | ⚠ Kembali Training; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 25 | Lulus, biaya wisuda sudah dicentang | Batalkan lulus | Staf Akademik | Ditolak | | |
| 26 | Lulus, sudah punya status alumni (Landbase) | Batalkan lulus | Staf Akademik | Ditolak | | |
| 27 | Lulus, Wisuda | Batalkan lulus | Staf Akademik | Ditolak: hanya selama Bisa wisuda | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 28 | Bisa wisuda | Tandai biaya wisuda sudah dibayar | Staf Akademik | Biaya wisuda tercentang; tetap Bisa wisuda | | |
| 29 | Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas | Tetapkan Wisuda | Staf Akademik | Menjadi Wisuda | | |
| 30 | Bisa wisuda, biaya wisuda belum dibayar | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya wisuda harus dibayar dulu | | |
| 31 | Wisuda | Batalkan Wisuda | Staf Akademik | Kembali Bisa wisuda; biaya wisuda tetap tercentang | | |
| 32 | Bisa wisuda | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 33 | Bisa wisuda, biaya wisuda sudah dibayar, tetapi biaya kuliah ternyata belum lunas (jumlahnya dikoreksi) | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya kuliah harus lunas, tanpa pengecualian | | |
| 34 | Wisuda | Tidak ikut, dengan alasan (mundur setelah ditetapkan) | Staf Akademik | Menjadi Tidak ikut | | |
| 35 | Tidak ikut | Batalkan Tidak ikut | Staf Akademik | Kembali Bisa wisuda | | |
| 36 | Bisa wisuda | Keluarkan dari wisuda, dengan alasan | Staf Akademik | Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi | | |
| 37 | Keluar wisuda | Batalkan keluar wisuda | Staf Akademik | ⚠ Kembali Bisa wisuda | | |

## Tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 38 | Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung | Tutup gelombang | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 39 | Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda | Tutup gelombang | Staf Akademik | Ditolak: semua harus Wisuda atau Tidak ikut dulu | | |
| 40 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda tetapi biaya kuliahnya belum lunas | Tutup gelombang | Staf Akademik | Ditolak: perbaiki jumlahnya atau batalkan Wisuda-nya dulu | | |
| 41 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda | Tutup gelombang | Staf Akademik | Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni | | |
| 42 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Tutup gelombang | Staf Akademik | Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 43 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 44 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 45 | Lulus, gelombangnya sudah ditutup | Hapus status alumni | Staf Akademik | ⚠ Ditolak: lulusan gelombang yang ditutup tetap punya status alumni | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 46 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 47 | In house | Lanjut program | Staf Akademik | Ditolak: hanya untuk mahasiswa Lulus | | |
| 48 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 49 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |

## Kelas dan kelas kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 50 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 51 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 52 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 53 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: aktifkan semester dulu | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur paket kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Aktifkan semester · Nonaktifkan semester · Hapus semester · Buat kelas kuliah · Hapus kelas kuliah · Atur dosen kelas kuliah · Atur jadwal kelas kuliah · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Atur tempat OJT dan pembimbing, mulai magang · Ubah status alumni · Lanjut program · Unggah laporan akhir (menjadi Lulus) · Batalkan lulus · Tindakan wisuda (bayar, wisuda, tidak ikut) · Keluarkan dari wisuda · Batalkan keluar wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Tutup gelombang wisuda

**Dosen:** Dosen mengubah tempat OJT mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
