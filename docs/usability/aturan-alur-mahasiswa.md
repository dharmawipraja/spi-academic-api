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
| 12 | Lulus | Ubah status ke In house lewat formulir | Staf Akademik | Ditolak: status Lulus tidak bisa diubah tangan; jalan kembalinya Urungkan unggah laporan atau Urungkan lulus | | |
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
| 51 | Lulus | Urungkan kembali | Staf Akademik | Dilewati dan disebut di hasil: magang mahasiswa Lulus tidak diurungkan; jalan kembalinya Urungkan unggah laporan | | |
| 52 | Lulus setelah kembali dari tempat magang (In house) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: laporannya sudah diunggah; jalan kembalinya Urungkan unggah laporan | | |
| 53 | Menunggu lunas (laporan sudah diterima) | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: langkah terakhirnya unggah laporan; jalan kembalinya Urungkan unggah laporan | | |
| 54 | Kembali dari tempat magang, lalu Lanjut program | Urungkan kembali (layar yang belum diperbarui) | Staf Akademik | Dilewati dan disebut di hasil: program berikutnya sudah dimulai | | |
| 55 | Training | Perbaiki tempat magang | Staf Akademik | Tempat magang diganti di catatan yang sama, tanpa baris riwayat baru; status tetap | | |
| 56 | Lulus | Perbaiki tempat magang | Staf Akademik | Ditolak: magang mahasiswa yang sudah Lulus tidak diubah lagi | | |
| 57 | Training sudah pindah ke Hotel B | Perbaiki tempat pertama menjadi Hotel B | Staf Akademik | Ditolak: dua tempat yang berurutan tidak boleh sama | | |
| 58 | Menunggu laporan (sudah kembali dari tempat magang) | Perbaiki dosen pembimbing ke dosen yang sudah tidak aktif | Staf Akademik | Dosen pembimbing diganti di catatan yang sama: magang yang sudah berakhir boleh mencatat dosen yang kini tidak aktif | | |
| 59 | Training | Perbaiki dosen pembimbing | Staf Akademik | Ditolak: dosen pembimbing magang yang berjalan diganti lewat Ganti dosen pembimbing | | |

## Lulus (syarat lulus: laporan akhir)

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 60 | Training, biaya kuliah lunas, belum ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus hari itu; magangnya berakhir Kembali pada hari itu; Menunggu gelombang berikutnya | | |
| 61 | Menunggu laporan (sudah kembali dari tempat magang), biaya kuliah lunas | Unggah laporan akhir | Staf Akademik | Menjadi Lulus; magangnya tetap berakhir Kembali seperti dicatat; belum ada gelombang terbuka, jadi Menunggu gelombang berikutnya | | |
| 62 | Training, biaya kuliah lunas, ada gelombang terbuka | Unggah laporan akhir | Staf Akademik | Menjadi Lulus dan langsung masuk gelombang itu sebagai Belum bayar | | |
| 63 | Training, biaya kuliah belum lunas | Unggah laporan akhir | Staf Akademik | Laporannya diterima dan disimpan; magangnya berakhir Kembali pada hari itu; tetap In house, di daftar Menunggu lunas | | |
| 64 | Training, sudah pindah ke Hotel B | Unggah laporan akhir dengan tanggal kembali sebelum mulai di Hotel B | Staf Akademik | Ditolak sebelum file dikirim ke Drive: tanggal kembali tidak boleh sebelum tempat magangnya sekarang dimulai | | |
| 65 | Menunggu laporan (sudah kembali dari tempat magang) | Unggah laporan akhir dengan tanggal kembali | Staf Akademik | Ditolak sebelum file dikirim ke Drive: kembalinya sudah tercatat; tanggal kembali hanya untuk mahasiswa Training | | |
| 66 | In house, belum pernah magang | Unggah laporan akhir | Staf Akademik | Ditolak: belum magang; mulai magang dulu dengan tanggal Mulai yang sebenarnya, lalu catat Kembali dari tempat magang | | |
| 67 | Cuti | Unggah laporan akhir | Staf Akademik | Ditolak, dengan alasannya | | |
| 68 | Naik program | Unggah laporan akhir | Staf Akademik | Ditolak: program yang ditinggalkan karena Naik program tidak diluluskan | | |
| 69 | Menunggu lunas (laporan sudah diterima) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti, tanggal diterimanya tetap; masih belum lunas, jadi tetap Menunggu lunas | | |
| 70 | Lulus, Belum bayar | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Lulus dan Belum bayar, tanggal lulus tidak berubah | | |
| 71 | Lulus, Batal wisuda | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Hanya filenya yang diganti; tetap Batal wisuda (yang mengembalikannya hanya Ikutkan wisuda lagi) | | |
| 72 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Unggah laporan akhir lagi (ganti file) | Staf Akademik | Laporan diganti; tetap Sudah diwisuda | | |
| 73 | Menunggu lunas, lalu kasir mencatat lunas; ada gelombang terbuka | Luluskan | Staf Akademik | Menjadi Lulus hari ini; masuk gelombang itu sebagai Belum bayar karena laporannya diterima sebelum Pendaftaran tutup | | |
| 74 | Menunggu lunas, biaya kuliah masih belum lunas | Luluskan | Staf Akademik | Dilewati dan disebut di hasil, dengan sisa biaya kuliahnya | | |
| 75 | Menunggu laporan (sudah kembali dari tempat magang) | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: laporan akhirnya belum diterima | | |
| 76 | Training | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: unggah laporan akhir dulu | | |
| 77 | Lulus | Luluskan | Staf Akademik | Dilewati dan disebut di hasil: sudah Lulus | | |

## Urungkan unggah laporan dan Urungkan lulus

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 78 | Lulus dari Training (laporan yang mengakhiri magangnya), Belum bayar | Urungkan unggah laporan | Staf Akademik | Kembali Training dengan tanggal sejaknya semula; magang yang diakhiri laporan berjalan lagi; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 79 | Lulus setelah kembali dari tempat magang (In house), Belum bayar | Urungkan unggah laporan | Staf Akademik | Kembali In house dengan tanggal sejaknya semula (Menunggu laporan); magangnya tetap berakhir Kembali; data wisuda dihapus, laporan ke tempat sampah Drive | | |
| 80 | Menunggu lunas (laporan yang mengakhiri magangnya) | Urungkan unggah laporan | Staf Akademik | Kembali Training sejak Mulai magang; magangnya berjalan lagi; laporan ke tempat sampah Drive | | |
| 81 | Lulus lewat Luluskan, Belum bayar | Urungkan lulus | Staf Akademik | Kembali In house, Menunggu lunas; laporannya tetap; data wisuda dihapus | | |
| 82 | Lulus dari Training (laporan yang mengakhiri magangnya) | Urungkan lulus | Staf Akademik | Ditolak: Lulus ini tercatat bersama unggah laporan; pakai Urungkan unggah laporan | | |
| 83 | In house | Urungkan lulus (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 84 | Menunggu laporan (belum ada laporan) | Urungkan unggah laporan (layar yang belum diperbarui) | Staf Akademik | Ditolak: langkah terakhirnya sudah berubah | | |
| 85 | Lulus lewat Luluskan, biaya wisuda sudah dicentang | Urungkan lulus | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 86 | Lulus dari Training, lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan tanpa dosen pembimbing pengganti | Staf Akademik | Ditolak dengan nama dosennya: magangnya tidak dibuka lagi di bawah dosen yang tidak aktif; pilih dosen pembimbing pengganti | | |
| 87 | Lulus dari Training, lalu dosen pembimbingnya dinonaktifkan | Urungkan unggah laporan dengan dosen pembimbing pengganti | Staf Akademik | Kembali Training sejak Mulai magang; magangnya berjalan lagi di bawah dosen pengganti; laporan ke tempat sampah Drive | | |
| 88 | Lulus lewat Luluskan | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya Luluskan; urungkan lulus dulu, lalu urungkan laporannya | | |
| 89 | Lulus setelah kembali dari tempat magang (In house), lewat unggah laporan | Urungkan lulus | Staf Akademik | Ditolak: Lulus ini tercatat bersama unggah laporan; pakai Urungkan unggah laporan | | |
| 90 | Menunggu lunas, lalu Cuti dan kembali In house | Urungkan unggah laporan | Staf Akademik | Ditolak: langkah terakhirnya sudah bukan unggah laporan | | |
| 91 | Lulus dari Training, lalu data D2 mahasiswa itu dibuat dan berstatus In house | Urungkan unggah laporan | Staf Akademik | Ditolak: satu orang hanya studi di satu program | | |
| 92 | Lulus, Terdaftar (biaya wisuda sudah dicentang) | Urungkan unggah laporan | Staf Akademik | Ditolak: hapus tanda bayar dulu | | |
| 93 | Lulus, Tidak ikut | Urungkan unggah laporan | Staf Akademik | Ditolak: pilih Ikutkan gelombang ini dulu | | |
| 94 | Lulus, sudah punya status alumni (Landbase) | Urungkan unggah laporan | Staf Akademik | Ditolak: hapus status alumni dulu | | |
| 95 | Lulus D1, sudah lanjut ke D2 | Urungkan unggah laporan | Staf Akademik | Ditolak: program D2 dimulai berdasarkan kelulusan D1; urungkan lanjut program dulu | | |
| 96 | Lulus, gelombangnya sudah ditutup (Sudah diwisuda) | Urungkan unggah laporan | Staf Akademik | Ditolak: kehadirannya sudah dicatat di gelombang yang ditutup | | |

## Status wisuda

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 97 | Belum bayar | Tandai sudah bayar | Staf Akademik | Terdaftar: biaya wisuda dicentang dan biaya kuliah lunas | | |
| 98 | Belum bayar, lalu kasir mencatat biaya kuliahnya belum lunas | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; menjadi Biaya kuliah belum lunas, belum terdaftar | | |
| 99 | Tidak ikut, biaya wisuda belum dicentang | Tandai sudah bayar | Staf Akademik | Uangnya dicatat; tetap Tidak ikut | | |
| 100 | Menunggu gelombang berikutnya (tidak ikut gelombang yang sudah ditutup) | Tandai sudah bayar | Staf Akademik | Dilewati: tanda bayar dicatat setelah masuk gelombang yang dibuka | | |
| 101 | Terdaftar | Tandai sudah bayar | Staf Akademik | Dilewati: biaya wisudanya sudah ditandai dibayar, tidak ada yang diubah | | |
| 102 | Belum bayar; layar lama mengirim data wisuda yang sudah tidak ada | Tandai sudah bayar | Staf Akademik | Dilewati: data wisudanya tidak ditemukan; muat ulang halaman | | |
| 103 | Batal wisuda | Tandai sudah bayar | Staf Akademik | Dilewati: pilih Ikutkan wisuda lagi dulu | | |
| 104 | Terdaftar | Hapus tanda bayar | Staf Akademik | Kembali Belum bayar | | |
| 105 | Batal wisuda, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Batal wisuda | | |
| 106 | Menunggu gelombang berikutnya, biaya wisuda sudah dicentang | Hapus tanda bayar | Staf Akademik | Tanda bayar dihapus; tetap Menunggu gelombang berikutnya (tanda bayar orang yang menunggu hanya bisa dihapus) | | |
| 107 | Belum bayar | Hapus tanda bayar | Staf Akademik | Dilewati: biaya wisudanya belum ditandai dibayar, tidak ada yang diubah | | |
| 108 | Sudah diwisuda | Hapus tanda bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |
| 109 | Belum bayar | Tidak ikut, dengan alasan | Staf Akademik | Menjadi Tidak ikut | | |
| 110 | Terdaftar | Tidak ikut, dengan alasan (mundur setelah terdaftar) | Staf Akademik | Menjadi Tidak ikut; biaya wisuda tetap tercentang | | |
| 111 | Tidak ikut | Tidak ikut lagi, dengan alasan lain | Staf Akademik | Dilewati: untuk mengganti alasannya, pilih Ikutkan gelombang ini dulu | | |
| 112 | Menunggu gelombang berikutnya (tidak ikut gelombang yang sudah ditutup) | Tidak ikut, dengan alasan | Staf Akademik | Dilewati: Tidak ikut dicatat setelah masuk gelombang yang dibuka | | |
| 113 | Menunggu gelombang berikutnya (tidak ikut gelombang yang sudah ditutup) | Ikutkan gelombang ini | Staf Akademik | Dilewati: ia ikut otomatis saat gelombang baru dibuka | | |
| 114 | Tidak ikut | Ikutkan gelombang ini | Staf Akademik | Kembali Belum bayar di gelombang itu; alasannya tetap ada di catatan audit | | |
| 115 | Belum bayar | Ikutkan gelombang ini | Staf Akademik | Dilewati: sudah ikut gelombang ini | | |
| 116 | Belum bayar | Batal wisuda, dengan alasan | Staf Akademik | Menjadi Batal wisuda: keluar dari gelombang dan tidak ikut gelombang mana pun | | |
| 117 | Batal wisuda | Batal wisuda lagi | Staf Akademik | Dilewati: sudah Batal wisuda, tidak ada yang diubah | | |
| 118 | Sudah diwisuda | Batal wisuda | Staf Akademik | Dilewati: sudah diwisuda | | |
| 119 | Batal wisuda, laporannya diterima sebelum Pendaftaran tutup gelombang yang terbuka | Ikutkan wisuda lagi | Staf Akademik | Masuk gelombang itu seperti Lulus yang baru: Belum bayar | | |
| 120 | Belum bayar | Ikutkan wisuda lagi | Staf Akademik | Dilewati: tidak sedang Batal wisuda | | |
| 121 | Tidak ikut | Urungkan tidak ikut | Staf Akademik | Kembali Belum bayar; alasannya hilang dari data wisuda, tetap ada di catatan audit | | |
| 122 | Terdaftar | Urungkan tandai sudah bayar | Staf Akademik | Tanda bayar yang sama dihapus: kembali Belum bayar | | |
| 123 | Batal wisuda sewaktu menunggu (belum ada gelombang terbuka), lalu gelombang baru dibuka | Urungkan batal wisuda | Staf Akademik | Masuk gelombang yang baru dibuka seperti Lulus yang baru (laporannya diterima sebelum Pendaftaran tutupnya): Belum bayar | | |
| 124 | Tidak ikut, lalu gelombangnya ditutup (menunggu gelombang berikutnya) | Urungkan tidak ikut | Staf Akademik | Dilewati: datanya sudah berubah sejak itu | | |
| 125 | Sudah diwisuda (biaya wisuda dicentang di gelombang itu) | Urungkan tandai sudah bayar | Staf Akademik | Dilewati: sudah diwisuda; kehadiran salah diperbaiki lewat Koreksi kehadiran | | |

## Buka dan tutup gelombang

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 126 | Menunggu gelombang berikutnya (tidak ikut gelombang yang sudah ditutup) | Buka gelombang baru, Pendaftaran tutup belum lewat | Staf Akademik | Masuk gelombang baru: Belum bayar | | |
| 127 | Menunggu gelombang berikutnya; laporannya diterima hari ini | Buka gelombang baru dengan Pendaftaran tutup yang sudah lewat | Staf Akademik | Gelombang dibuka; mahasiswa ini tetap menunggu karena laporannya masuk setelah Pendaftaran tutup | | |
| 128 | Belum bayar di gelombang yang terbuka | Buka gelombang baru | Staf Akademik | Ditolak: tutup dulu gelombang yang terbuka | | |
| 129 | Menunggu: laporannya masuk setelah Pendaftaran tutup gelombang yang terbuka | Ubah gelombang: Pendaftaran tutup dimundurkan melewati hari laporannya | Staf Akademik | Masuk gelombang itu: Belum bayar | | |
| 130 | Belum bayar di gelombang yang terbuka | Ubah gelombang: tanggal upacara sebelum Pendaftaran tutup | Staf Akademik | Ditolak: upacara pada atau setelah Pendaftaran tutup | | |
| 131 | Gelombang dengan mahasiswa Terdaftar, upacara belum berlangsung | Catat kehadiran dan tutup | Staf Akademik | Ditolak: gelombang ditutup setelah upacara | | |
| 132 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Sudah diwisuda di gelombang itu; status alumni menjadi Alumni | | |
| 133 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Catat kehadiran dan tutup, mahasiswa ini tidak dicentang | Staf Akademik | Tidak hadir: menunggu gelombang berikutnya dengan tanda bayarnya; status alumni menjadi Alumni | | |
| 134 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "belum bayar biaya wisuda": menunggu gelombang berikutnya; status alumni menjadi Alumni | | |
| 135 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Belum bayar | Catat kehadiran dan tutup, mahasiswa ini dicentang hadir | Staf Akademik | Ditolak: hanya mahasiswa Terdaftar yang bisa ditandai hadir | | |
| 136 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Biaya kuliah belum lunas | Catat kehadiran dan tutup | Staf Akademik | Tidak ikut dengan alasan "biaya kuliah belum lunas": menunggu gelombang berikutnya dengan tanda bayarnya; gelombangnya tetap ditutup | | |
| 137 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Tidak ikut | Catat kehadiran dan tutup | Staf Akademik | Menunggu gelombang berikutnya, alasannya tercatat di gelombang itu; status alumni menjadi Alumni | | |
| 138 | Terdaftar, upacara belum berlangsung | Hapus gelombang | Staf Akademik | Gelombang dihapus; mahasiswa ini kembali menunggu dengan tanda bayarnya | | |
| 139 | Gelombang yang upacaranya sudah lewat, mahasiswa ini Terdaftar | Hapus gelombang | Staf Akademik | Ditolak: setelah upacara gelombang ditutup dengan kehadirannya | | |
| 140 | Sudah diwisuda (gelombangnya sudah ditutup) | Hapus gelombang | Staf Akademik | Ditolak: gelombang yang ditutup tidak dihapus | | |

## Koreksi kehadiran

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 141 | Sudah diwisuda; belum ada gelombang terbuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Tidak hadir: menunggu gelombang berikutnya dengan tanda bayarnya; status alumni tetap | | |
| 142 | Sudah diwisuda; gelombang berikutnya sudah dibuka | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Masuk gelombang yang terbuka seperti Ikutkan wisuda lagi: Terdaftar karena tanda bayarnya terbawa | | |
| 143 | Tidak hadir di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu | | |
| 144 | Tidak ikut karena biaya kuliah belum lunas, lalu kasir mencatat lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Sudah diwisuda di gelombang itu (kasir dibaca ulang) | | |
| 145 | Tidak ikut karena biaya kuliah belum lunas; kasir masih mencatat belum lunas | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: biaya kuliah belum lunas, dengan sisanya | | |
| 146 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: hanya Tidak ikut karena biaya kuliah belum lunas yang bisa menjadi Hadir | | |
| 147 | Tidak hadir di gelombang yang ditutup, lalu gelombang sesudahnya juga ditutup | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: gelombang sesudahnya sudah ditutup | | |
| 148 | Tidak hadir, lalu tanda bayarnya dihapus | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: Hadir perlu biaya wisuda yang ditandai dibayar | | |
| 149 | Tidak hadir, lalu Batal wisuda | Koreksi kehadiran menjadi Hadir | Staf Akademik | ⚠ Ditolak: pilih Ikutkan wisuda lagi dulu | | |
| 150 | Sudah diwisuda (gelombangnya sudah ditutup) | Koreksi kehadiran menjadi Hadir | Staf Akademik | Ditolak: kehadirannya sudah tercatat Hadir, tidak ada yang diubah | | |
| 151 | Tidak ikut (alasan lain) di gelombang yang ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: Tidak ikut tidak dikoreksi menjadi Tidak hadir | | |
| 152 | Terdaftar di gelombang yang upacaranya sudah lewat, belum ditutup | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: kehadirannya dicatat lewat Catat kehadiran dan tutup | | |
| 153 | Sudah diwisuda; layar lama mengirim data wisuda yang tidak ada di gelombang itu | Koreksi kehadiran menjadi Tidak hadir | Staf Akademik | Ditolak: mahasiswa itu tidak tercatat di gelombang ini; muat ulang halaman | | |

## Status alumni

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 154 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja | Staf Akademik | Menjadi Landbase (boleh sebelum wisuda) | | |
| 155 | Lulus, Belum bayar | Ubah status alumni ke Landbase dengan tempat kerja, Sejak besok | Staf Akademik | Ditolak: Sejak tidak boleh melewati hari ini; status alumni dicatat pada harinya | | |
| 156 | In house | Ubah status alumni ke Landbase | Staf Akademik | Dilewati: status alumni hanya untuk mahasiswa Lulus | | |
| 157 | Sudah diwisuda di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni | | |
| 158 | Tidak hadir di gelombang yang ditutup | Hapus status alumni | Staf Akademik | Ditolak: mahasiswa gelombang yang ditutup tetap punya status alumni, hadir atau tidak | | |
| 159 | Batal wisuda, lalu gelombangnya ditutup (menjadi Alumni) | Hapus status alumni | Staf Akademik | ⚠ Status alumni dihapus: ia tidak tercatat di gelombang yang ditutup | | |

## Program

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 160 | In house D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house dengan NIM yang sama; data D1 menjadi Naik program dan keluar dari kelasnya | | |
| 161 | Cuti D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 In house; data D1 menjadi Naik program, alasan cuti dihapus | | |
| 162 | Lulus D1 | Lanjut program ke D2 | Staf Akademik | Data baru D2 dengan NIM yang sama; data D1 tetap Lulus | | |
| 163 | Training | Lanjut program | Staf Akademik | Ditolak: catat Kembali dari tempat magang dulu | | |
| 164 | Keluar | Lanjut program | Staf Akademik | Ditolak | | |
| 165 | In house D1 | Lanjut program ke D1 | Staf Akademik | Ditolak: program baru harus lebih tinggi | | |
| 166 | In house D1 FBS | Lanjut program ke D2 HK | Staf Akademik | Ditolak: program baru harus di jurusan yang sama | | |
| 167 | In house D1 | Lanjut program ke D3 | Staf Akademik | Boleh melompati satu program; data D1 menjadi Naik program | | |
| 168 | Naik program (D1, sudah lanjut ke D2) | Lanjut program dari data D1 | Staf Akademik | Ditolak | | |
| 169 | Lulus D1, sudah lanjut ke D2 | Lanjut program dari data D1 | Staf Akademik | Ditolak: lanjut program hanya dari data program terbaru | | |
| 170 | In house D1 di kelas A, sudah punya kelas kuliah semester ini | Lanjut program ke D2 | Staf Akademik | Data D1 menjadi Naik program, keluar dari kelas A dan dari kelas kuliahnya mulai semester ini | | |
| 171 | Naik program D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 kembali In house | | |
| 172 | Lulus D1, sudah lanjut ke D2 | Urungkan lanjut program (dari data D2) | Staf Akademik | Data D2 dihapus; data D1 tetap Lulus | | |
| 173 | In house, data pertama (bukan hasil Lanjut program) | Urungkan lanjut program | Staf Akademik | Ditolak: tidak ada lanjut program yang bisa diurungkan | | |
| 174 | Naik program D1, data D2 sudah punya kelas kuliah | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 175 | Naik program D1, data D2 sudah mulai magang | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru sudah dipakai | | |
| 176 | Naik program D1, data D2 sudah Cuti | Urungkan lanjut program (dari data D2) | Staf Akademik | Ditolak: program baru bukan In house lagi | | |
| 177 | Naik program | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program data Naik program tidak diubah | | |
| 178 | Lulus | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program yang sudah diselesaikan tidak diubah; gunakan Lanjut program | | |
| 179 | In house | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Program berubah | | |
| 180 | In house di kelas A, sudah punya kelas kuliah semester ini | Ubah program (D1 ke D2) lewat formulir | Staf Akademik | Ditolak: program hanya bisa dikoreksi sebelum ada kelas kuliah | | |

## Kelas dan kelas kuliah

| No | Keadaan mahasiswa | Tindakan | Oleh | Hasil yang seharusnya | Setuju? | Catatan |
|---|---|---|---|---|---|---|
| 181 | In house di kelas A, sudah punya kelas kuliah semester ini | Pindah ke kelas B | Staf Akademik | Pindah ke kelas B; keluar dari kelas kuliah kelas A dan masuk ke kelas kuliah kelas B | | |
| 182 | Naik program D1, dulu di kelas A | Pindah ke kelas B | Staf Akademik | Ditolak: data Naik program tidak masuk kelas lagi | | |
| 183 | In house di kelas A, sudah punya kelas kuliah, tidak ada semester aktif | Pindah ke kelas B | Staf Akademik | Ditolak: aktifkan semester dulu, agar kelas kuliahnya ikut pindah dengan benar | | |
| 184 | In house di kelas A, kelas kuliahnya belum dibuat | Buat kelas kuliah untuk kelas A | Staf Akademik | Kelas kuliah dibuat dan mahasiswa In house kelas A masuk ke dalamnya | | |
| 185 | In house di kelas A, kelas kuliahnya belum dibuat, tidak ada semester aktif | Buat kelas kuliah untuk kelas A | Staf Akademik | Ditolak: aktifkan semester dulu | | |
| 186 | In house di kelas A, baru kembali dari tempat magang, belum ikut kelas kuliah kelas A semester ini | Tambah ke kelas kuliah semester ini | Staf Akademik | Masuk ke kelas kuliah kelas A semester aktif yang belum diikutinya | | |
| 187 | Training | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: hanya mahasiswa In house; catat Kembali dari tempat magang dulu | | |
| 188 | In house tanpa kelas | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: pilih kelasnya dulu | | |
| 189 | In house di kelas A, tidak ada semester aktif | Tambah ke kelas kuliah semester ini | Staf Akademik | Ditolak: aktifkan semester dulu | | |

## Siapa boleh melakukan apa

Pengguna dengan peran lain mendapat penolakan. Pimpinan dan calon mahasiswa belum punya tugas di rilis 1, dan mahasiswa belum masuk aplikasi.

**Siapa saja:** Masuk

**Semua pengguna yang sudah masuk:** Keluar dari aplikasi · Ganti kata sandi sendiri

**Admin Sistem:** Tambah pengguna · Ubah atau nonaktifkan pengguna · Atur peran pengguna · Reset kata sandi · Tambah pegawai · Ubah pegawai · Impor pegawai

**Staf Akademik:** Tambah jurusan · Ubah jurusan · Hapus jurusan · Tambah mata kuliah · Ubah mata kuliah · Hapus mata kuliah · Impor mata kuliah · Atur paket kurikulum · Impor kurikulum · Tambah kelas · Ubah kelas · Hapus kelas · Impor kelas · Tambah semester · Aktifkan semester · Nonaktifkan semester · Hapus semester · Buat kelas kuliah · Hapus kelas kuliah · Atur dosen kelas kuliah · Atur jadwal kelas kuliah · Tambah mahasiswa ke kelas kuliah · Keluarkan mahasiswa dari kelas kuliah · Tambah mitra · Ubah mitra · Unggah MoU mitra · Tambah mahasiswa · Ubah data atau status mahasiswa · Perbaiki tanggal di riwayat status · Impor mahasiswa · Pratinjau ubah status massal · Ubah status perkuliahan massal · Ubah status alumni · Lanjut program · Urungkan lanjut program · Tambah ke kelas kuliah semester ini · Mulai magang · Kembali dari tempat magang · Pindah tempat · Ganti dosen pembimbing · Urungkan langkah magang terakhir · Perbaiki tempat magang · Perbaiki magang yang sudah berakhir (tanggal berakhir, dosen pembimbing) · Unggah laporan akhir (Lulus bila biaya kuliah lunas) · Luluskan · Urungkan unggah laporan · Urungkan lulus · Tindakan wisuda (Tandai sudah bayar, Hapus tanda bayar, Tidak ikut, Ikutkan gelombang ini, Batal wisuda, Ikutkan wisuda lagi) · Urungkan tindakan wisuda · Buka gelombang wisuda · Ubah gelombang wisuda · Hapus gelombang wisuda (sebelum upacara) · Catat kehadiran dan tutup gelombang wisuda · Koreksi kehadiran

**Dosen:** Dosen memindahkan tempat magang mahasiswa bimbingannya

---

Dasar keputusan tiap baris tercatat di `academic-api/test/transition-table.ts` dan `test/permission-table.ts`. Setelah ada perubahan, buat ulang dokumen ini dengan `node test/render-rule-tables.ts`.
