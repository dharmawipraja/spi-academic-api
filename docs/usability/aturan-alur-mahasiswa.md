# Aturan alur mahasiswa: untuk diperiksa Staf Akademik

Setiap baris adalah satu keadaan mahasiswa, satu tindakan, dan hasil yang seharusnya terjadi di aplikasi. Semua baris sudah diuji otomatis dan aplikasi berperilaku persis seperti tertulis. Yang perlu diperiksa: apakah hasil itu memang benar menurut cara kerja SPI.

Cara memeriksa: isi kolom "Setuju?" dengan Ya atau Tidak. Bila Tidak, tulis yang benar di Catatan. Baris bertanda ⚠ belum punya dasar keputusan tertulis, jadi mohon perhatian khusus.


## Status perkuliahan

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 1 | In house | Ubah status ke Training | Staf Akademik | Ditolak: Training dimulai dengan Mulai magang | | |
| 2 | Training | Ubah status ke In house | Staf Akademik | Ditolak: mahasiswa yang kembali dari tempat magang dicatat dengan Kembali dari tempat magang | | |
| 3 | Training | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti; magangnya berakhir (Berhenti) pada tanggal itu | | |
| 4 | Training | Ubah status massal ke In house | Staf Akademik | Dilewati dan disebut di hasil: Training kembali ke In house lewat Kembali dari tempat magang | | |
| 5 | In house | Ubah status ke Cuti tanpa alasan | Staf Akademik | Ditolak: Cuti perlu alasan | | |
| 6 | In house | Ubah status ke Cuti dengan alasan | Staf Akademik | Menjadi Cuti, alasannya disimpan | | |
| 7 | In house | Ubah status ke Cuti dengan alasan, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status dicatat pada harinya | | |
| 8 | In house | Ubah status ke Keluar tanpa alasan | Staf Akademik | Ditolak: Keluar perlu alasan | | |
| 9 | Training | Ubah status ke Keluar dengan alasan | Staf Akademik | Menjadi Keluar (tidak bisa masuk aplikasi lagi); magangnya berakhir (Berhenti) | | |
| 10 | Cuti | Ubah status ke In house | Staf Akademik | Kembali In house, alasan cuti dihapus | | |
| 11 | Keluar | Ubah status ke In house (salah input) | Staf Akademik | Kembali In house | | |
| 12 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembali hanya Batalkan lulus | | |
| 13 | Lulus | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |
| 14 | Training, sudah pindah tempat | Ubah status massal ke Cuti, tanggal sebelum tempat sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal mulai tempatnya; mahasiswa lain tetap diubah | | |
| 15 | Menunggu laporan (sudah kembali dari tempat magang hari ini) | Ubah status massal ke Cuti, tanggal sebelum status sekarang dimulai | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap diubah | | |
| 16 | Keluar, sudah punya data program lain yang In house | Ubah status massal ke Cuti | Staf Akademik | Dilewati dan disebut di hasil: satu mahasiswa hanya punya satu program yang berjalan; mahasiswa lain tetap diubah | | |
| 17 | Training | Ubah Sejak saja di formulir status | Staf Akademik | Ditolak: tanggal Training dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 18 | Cuti | Perbaiki tanggal status | Staf Akademik | Tanggal Cuti dipindah, di antara status sebelum dan sesudahnya | | |
| 19 | Training | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Training dicatat lewat Mulai magang, jadi diubah lewat Perbaiki di bagian Magang | | |
| 20 | Lulus | Perbaiki tanggal status | Staf Akademik | Ditolak: tanggal Lulus tidak diperbaiki | | |
| 21 | Naik program | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Naik program tidak diubah tangan | | |
| 22 | Naik program | Ubah status massal ke Keluar | Staf Akademik | Dilewati dan disebut di hasil; mahasiswa lain tetap diubah | | |

## Magang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 23 | In house | Mulai magang dengan tempat magang dan dosen pembimbing | Staf Akademik | Menjadi Training sejak hari Mulai, dengan magang yang berjalan di tempat magang dan dengan dosen pembimbing itu | | |
| 24 | Cuti | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 25 | Naik program | Mulai magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa In house yang mulai magang | | |
| 26 | Training | Kembali dari tempat magang | Staf Akademik | Menjadi In house pada hari itu; magangnya berakhir Kembali dan menunggu laporan; kelas dan kelas kuliah tidak berubah | | |
| 27 | In house | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 28 | Menunggu laporan (sudah kembali dari tempat magang) | Kembali dari tempat magang | Staf Akademik | Dilewati dan disebut di hasil: sudah kembali | | |
| 29 | Menunggu laporan (sudah kembali dari tempat magang) | Mulai magang di tempat lain | Staf Akademik | Menjadi Training lagi dengan magang baru; magang yang sudah berakhir tetap tercatat | | |
| 30 | Menunggu laporan (sudah kembali dari tempat magang hari ini) | Mulai magang bertanggal sebelum hari kembali | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal berakhirnya magang sebelumnya; mahasiswa lain tetap mulai | | |
| 31 | In house sejak hari ini (kembali dari Cuti), belum pernah magang | Mulai magang bertanggal sebelum hari itu | Staf Akademik | Dilewati dan disebut di hasil dengan tanggal status sekarang; mahasiswa lain tetap mulai | | |
| 32 | Training | Pindah tempat ke Hotel B | Staf Akademik | Tetap Training dan magang yang sama; tempat baru dari hari itu | | |
| 33 | Training | Pindah tempat bertanggal sebelum Mulai | Staf Akademik | Dilewati dan disebut di hasil: tanggal pindah harus setelah awal tempat sekarang | | |
| 34 | Training sudah pindah ke Hotel B | Pindah tempat ke Hotel B | Staf Akademik | Dilewati dan disebut di hasil: sudah di tempat itu | | |
| 35 | Training sudah pindah ke Hotel B | Kembali dari tempat magang bertanggal sebelum pindah | Staf Akademik | Dilewati dan disebut di hasil: magang tidak bisa berakhir sebelum tempat sekarang dimulai | | |
| 36 | Training sudah pindah ke Hotel B | Kembali dari tempat magang | Staf Akademik | Menjadi In house; magangnya berakhir Kembali di tempat terakhir dengan kedua tempat tercatat | | |
| 37 | Training | Ganti dosen pembimbing | Staf Akademik | Magang yang berjalan memakai dosen pembimbing baru; tempat dan status tetap | | |
| 38 | In house | Ganti dosen pembimbing | Staf Akademik | Dilewati dan disebut di hasil: hanya mahasiswa yang sedang magang | | |
| 39 | Training | Ganti dosen pembimbing ke dosen pembimbingnya sendiri | Staf Akademik | Tidak berubah, tidak dihitung dan tidak dilewati: tidak ada yang perlu diubah | | |
| 40 | Training, dibimbing dosen ini | Pindah tempat | Dosen pembimbingnya | Tetap Training; tempat magang berganti dari hari itu | | |
| 41 | Training, dibimbing dosen lain | Pindah tempat | Dosen lain | Tidak berubah dan tidak menyebut mahasiswanya: dosen hanya bisa memindahkan mahasiswa bimbingannya | | |
| 42 | Menunggu laporan, dosen pembimbing terakhirnya dosen ini | Pindah tempat | Dosen pembimbingnya | Tidak berubah: dosen hanya memindahkan mahasiswa yang sedang magang | | |
| 43 | Training | Urungkan mulai magang | Staf Akademik | Magangnya dihapus; kembali In house dengan tanggal sejak sebelum Mulai | | |
| 44 | Training dari impor | Urungkan mulai magang | Staf Akademik | Dilewati dan disebut di hasil: magang dari impor tidak dihapus; diperbaiki lewat Perbaiki | | |
| 45 | Training sudah pindah ke Hotel B | Urungkan pindah | Staf Akademik | Tempat terbarunya dihapus; tetap Training di tempat sebelumnya | | |
| 46 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan kembali | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang | | |
| 47 | Cuti, dan Cuti itu menghentikan magangnya | Urungkan berhenti | Staf Akademik | Magangnya dibuka lagi; kembali Training sejak Mulai magang, alasan cuti dihapus | | |
| 48 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali tanpa dosen pembimbing pengganti | Staf Akademik | Dilewati dan disebut di hasil dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif | | |
| 49 | Menunggu laporan, lalu dosen pembimbingnya dinonaktifkan | Urungkan kembali dengan dosen pembimbing pengganti | Staf Akademik | Magangnya dibuka lagi di bawah dosen pengganti; kembali Training sejak Mulai magang | | |
| 50 | Menunggu laporan (sudah kembali dari tempat magang) | Urungkan mulai magang (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah magang terakhirnya sudah bukan Mulai | | |
| 51 | Lulus | Urungkan kembali | Staf Akademik | Dilewati dan disebut di hasil: magang mahasiswa Lulus tidak diurungkan; jalan kembalinya Batalkan lulus | | |
| 52 | Lulus setelah kembali dari tempat magang (In house) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diunggah; jalan kembalinya Batalkan lulus | | |
| 53 | Kembali dari tempat magang, lalu Lanjut program | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: program berikutnya sudah dimulai | | |
| 54 | Training | Perbaiki tempat magang | Staf Akademik | Tempat magang diganti di catatan yang sama, tanpa baris riwayat baru; status tetap | | |
| 55 | Lulus | Perbaiki tempat magang | Staf Akademik | Ditolak: magang mahasiswa yang sudah Lulus tidak diubah lagi | | |
| 56 | Training sudah pindah ke Hotel B | Perbaiki tempat pertama menjadi Hotel B | Staf Akademik | Ditolak: dua tempat yang berurutan tidak boleh sama | | |
| 57 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki dosen pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Dosen pembimbing diganti di catatan yang sama: magang yang sudah berakhir boleh mencatat dosen yang kini tidak aktif | | |
| 58 | Training | Perbaiki dosen pembimbing | Staf Akademik | Ditolak: dosen pembimbing magang yang berjalan diganti lewat Ganti dosen pembimbing | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 59 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; magangnya berakhir Kembali pada hari itu; menunggu gelombang berikutnya | | |
| 60 | Menunggu laporan (sudah kembali dari tempat magang), biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda; magangnya tetap berakhir Kembali seperti dicatat | | |
| 61 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan Bisa wisuda, langsung masuk gelombang itu | | |
| 62 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Ditolak: biaya kuliah harus lunas dulu | | |
| 63 | In house, belum pernah magang | Unggah laporan akhir | Staf Akademik | Ditolak: belum magang; mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang | | |
| 64 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 65 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 66 | Lulus, Bisa wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Bisa wisuda, tanggal lulus tidak berubah | | |
| 67 | Lulus, Keluar wisuda | Unggah laporan akhir lagi | Staf Akademik | Kembali Bisa wisuda (jalan kembali bila dikeluarkan karena salah) | | |
| 68 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |

## Batalkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 69 | Lulus dari Training, Bisa wisuda, biaya wisuda belum dicentang, tanpa status alumni | Batalkan lulus | Staf Akademik | Kembali Training dengan tanggal sejaknya semula; magang yang diselesaikan laporan dibuka lagi; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 70 | Lulus setelah kembali dari tempat magang (In house), Bisa wisuda, biaya wisuda belum dicentang | Batalkan lulus | Staf Akademik | Kembali In house dengan tanggal sejaknya semula; magangnya tetap berakhir Kembali; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 71 | Lulus, biaya wisuda sudah dicentang | Batalkan lulus | Staf Akademik | Ditolak | | |
| 72 | Lulus, sudah punya status alumni (Landbase) | Batalkan lulus | Staf Akademik | Ditolak | | |
| 73 | Lulus, Wisuda | Batalkan lulus | Staf Akademik | Ditolak: hanya selama Bisa wisuda | | |
| 74 | Lulus D1, sudah lanjut ke D2 | Batalkan lulus | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1 | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 75 | Bisa wisuda | Tandai biaya wisuda sudah dibayar | Staf Akademik | Biaya wisuda tercentang; tetap Bisa wisuda | | |
| 76 | Bisa wisuda, biaya wisuda sudah dibayar, biaya kuliah lunas | Tetapkan Wisuda | Staf Akademik | Menjadi Wisuda | | |
| 77 | Bisa wisuda, biaya wisuda belum dibayar | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya wisuda harus dibayar dulu | | |
| 78 | Wisuda | Batalkan Wisuda | Staf Akademik | Kembali Bisa wisuda; biaya wisuda tetap tercentang | | |
| 79 | Bisa wisuda | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 80 | Bisa wisuda, biaya wisuda sudah dibayar, tetapi biaya kuliah ternyata belum lunas (kasir mengoreksi jumlahnya) | Tetapkan Wisuda | Staf Akademik | Dilewati: biaya kuliah harus lunas, tanpa pengecualian | | |
| 81 | Wisuda | Tidak ikut, dengan alasan (mundur setelah ditetapkan) | Staf Akademik | Menjadi Tidak ikut | | |
| 82 | Tidak ikut | Batalkan Tidak ikut | Staf Akademik | Kembali Bisa wisuda | | |
| 83 | Bisa wisuda | Keluarkan dari wisuda, dengan alasan | Staf Akademik | Menjadi Keluar wisuda; tidak pernah ikut gelombang lagi | | |
| 84 | Keluar wisuda | Batalkan keluar wisuda | Staf Akademik | Kembali Bisa wisuda, di tempatnya semula: gelombang yang sama bila masih terbuka; kalau tidak, seperti laporan yang baru diunggah | | |

## Tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 85 | Gelombang dengan mahasiswa Wisuda, upacara belum berlangsung | Tutup gelombang | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 86 | Gelombang yang upacaranya sudah lewat, masih ada yang Bisa wisuda | Tutup gelombang | Staf Akademik | Ditolak: semua harus Wisuda atau Tidak ikut dulu | | |
| 87 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda tetapi biaya kuliahnya belum lunas | Tutup gelombang | Staf Akademik | Ditolak: jumlahnya perlu dikoreksi di kasir, atau batalkan Wisuda-nya dulu | | |
| 88 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Wisuda | Tutup gelombang | Staf Akademik | Tercatat Wisuda di gelombang itu (final); status alumni menjadi Alumni | | |
| 89 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Tutup gelombang | Staf Akademik | Pindah ke gelombang berikutnya sebagai Bisa wisuda; status alumni menjadi Alumni | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 90 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 91 | Lulus, Bisa wisuda | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 92 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 93 | Lulus, gelombangnya sudah ditutup | Hapus status alumni | Staf Akademik | ⚠ Ditolak: lulusan gelombang yang ditutup tetap punya status alumni | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 94 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 95 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 96 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 97 | Training | Lanjut program | Staf Akademik | Ditolak: catat Kembali dari tempat magang dulu | | |
| 98 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 99 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 100 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 101 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 102 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 103 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 104 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 105 | Naik program D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 106 | Lulus D1, sudah lanjut ke D2 | Batalkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 107 | In house, data pertama (bukan hasil Lanjut program) | Batalkan lanjut program | Staf Akademik | Ditolak: tidak ada yang dibatalkan | | |
| 108 | Naik program D1, data D2 sudah punya kelas kuliah | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 109 | Naik program D1, data D2 sudah mulai magang | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 110 | Naik program D1, data D2 sudah Cuti | Batalkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 111 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 112 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 113 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 114 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan kelas kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 115 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 116 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 117 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 118 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 119 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: aktifkan semester dulu | | |
| 120 | In house di kelas A, baru kembali dari tempat magang, belum ikut kelas kuliah kelas A semester ini | Tambah ke kelas kuliah semester ini | Staf Akademik | Masuk ke kelas kuliah kelas A semester aktif yang belum diikutinya | | |
| 121 | Training | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: hanya mahasiswa In house; catat Kembali dari tempat magang dulu | | |
| 122 | In house tanpa kelas | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: pilih kelasnya dulu | | |
| 123 | In house di kelas A, tidak ada semester aktif | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: aktifkan semester dulu | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur paket kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Aktifkan semester · Nonaktifkan semester · Hapus semester · Buat kelas kuliah · Hapus kelas kuliah · Atur dosen kelas kuliah · Atur jadwal kelas kuliah · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Perbaiki tanggal di riwayat status · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Ubah status alumni · Lanjut program · Batalkan lanjut program · Tambah ke kelas kuliah semester ini · Mulai magang · Kembali dari tempat magang · Pindah tempat · Ganti dosen pembimbing · Urungkan langkah magang terakhir · Perbaiki tempat magang · Perbaiki magang yang sudah berakhir (tanggal berakhir, dosen pembimbing) · Unggah laporan akhir (menjadi Lulus) · Batalkan lulus · Tindakan wisuda (bayar, wisuda, tidak ikut) · Keluarkan dari wisuda · Batalkan keluar wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Tutup gelombang wisuda

**Dosen:** Dosen memindahkan tempat magang mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
