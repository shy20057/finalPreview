package com.finalprep.app;

import android.util.Base64;
import android.util.Xml;

import org.xmlpull.v1.XmlPullParser;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Zero-dependency pure Android Office (.docx / .xlsx) text extractor.
 */
public final class DocumentExtractor {
    private DocumentExtractor() {}

    public static String extract(String fileName, String base64Data) {
        if (base64Data == null || base64Data.isEmpty()) return "";
        String lower = fileName != null ? fileName.toLowerCase(Locale.ROOT) : "";
        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            if (lower.endsWith(".docx")) {
                return extractDocx(bytes);
            }
            if (lower.endsWith(".xlsx")) {
                return extractXlsx(bytes);
            }
            return new String(bytes, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    private static Map<String, byte[]> unzipEntries(byte[] zipBytes) throws Exception {
        Map<String, byte[]> files = new LinkedHashMap<>();
        try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(zipBytes))) {
            ZipEntry entry;
            byte[] buf = new byte[4096];
            while ((entry = zis.getNextEntry()) != null) {
                if (entry.isDirectory()) continue;
                String name = entry.getName();
                if (name.endsWith(".xml")) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    int n;
                    while ((n = zis.read(buf)) > 0) {
                        bos.write(buf, 0, n);
                    }
                    files.put(name, bos.toByteArray());
                }
                zis.closeEntry();
            }
        }
        return files;
    }

    private static String extractDocx(byte[] bytes) throws Exception {
        Map<String, byte[]> files = unzipEntries(bytes);
        byte[] docXml = files.get("word/document.xml");
        if (docXml == null) return "";

        StringBuilder out = new StringBuilder();
        XmlPullParser parser = Xml.newPullParser();
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false);
        parser.setInput(new ByteArrayInputStream(docXml), "UTF-8");

        StringBuilder currentPara = new StringBuilder();
        int event = parser.getEventType();
        while (event != XmlPullParser.END_DOCUMENT) {
            String tag = parser.getName();
            if (event == XmlPullParser.START_TAG) {
                if ("w:t".equals(tag) || "t".equals(tag)) {
                    String txt = parser.nextText();
                    if (txt != null) currentPara.append(txt);
                } else if ("w:tab".equals(tag)) {
                    currentPara.append('\t');
                }
            } else if (event == XmlPullParser.END_TAG) {
                if ("w:tc".equals(tag)) {
                    currentPara.append('\t');
                } else if ("w:p".equals(tag) || "w:tr".equals(tag)) {
                    String line = currentPara.toString().trim();
                    if (!line.isEmpty()) {
                        out.append(line).append('\n');
                    }
                    currentPara.setLength(0);
                }
            }
            event = parser.next();
        }
        return out.toString().trim();
    }

    private static String extractXlsx(byte[] bytes) throws Exception {
        Map<String, byte[]> files = unzipEntries(bytes);
        List<String> sharedStrings = new ArrayList<>();
        byte[] sstXml = files.get("xl/sharedStrings.xml");
        if (sstXml != null) {
            XmlPullParser p = Xml.newPullParser();
            p.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false);
            p.setInput(new ByteArrayInputStream(sstXml), "UTF-8");
            StringBuilder siText = new StringBuilder();
            boolean inSi = false;
            int ev = p.getEventType();
            while (ev != XmlPullParser.END_DOCUMENT) {
                String tag = p.getName();
                if (ev == XmlPullParser.START_TAG) {
                    if ("si".equals(tag)) {
                        inSi = true;
                        siText.setLength(0);
                    } else if (inSi && "t".equals(tag)) {
                        String t = p.nextText();
                        if (t != null) siText.append(t);
                    }
                } else if (ev == XmlPullParser.END_TAG && "si".equals(tag)) {
                    sharedStrings.add(siText.toString());
                    inSi = false;
                }
                ev = p.next();
            }
        }

        StringBuilder out = new StringBuilder();
        for (Map.Entry<String, byte[]> entry : files.entrySet()) {
            String key = entry.getKey();
            if (!key.startsWith("xl/worksheets/sheet") || !key.endsWith(".xml")) continue;
            XmlPullParser p = Xml.newPullParser();
            p.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false);
            p.setInput(new ByteArrayInputStream(entry.getValue()), "UTF-8");

            List<String> rowCells = new ArrayList<>();
            String cellType = "";
            StringBuilder cellVal = new StringBuilder();
            int ev = p.getEventType();
            while (ev != XmlPullParser.END_DOCUMENT) {
                String tag = p.getName();
                if (ev == XmlPullParser.START_TAG) {
                    if ("row".equals(tag)) {
                        rowCells.clear();
                    } else if ("c".equals(tag)) {
                        cellType = p.getAttributeValue(null, "t");
                        if (cellType == null) cellType = "";
                        cellVal.setLength(0);
                    } else if ("v".equals(tag) || "t".equals(tag)) {
                        String txt = p.nextText();
                        if (txt != null) cellVal.append(txt);
                    }
                } else if (ev == XmlPullParser.END_TAG) {
                    if ("c".equals(tag)) {
                        String raw = cellVal.toString().trim();
                        if ("s".equals(cellType) && !raw.isEmpty()) {
                            try {
                                int idx = Integer.parseInt(raw);
                                if (idx >= 0 && idx < sharedStrings.size()) {
                                    raw = sharedStrings.get(idx);
                                }
                            } catch (Exception ignored) {}
                        }
                        if (!raw.isEmpty()) rowCells.add(raw);
                    } else if ("row".equals(tag)) {
                        if (!rowCells.isEmpty()) {
                            for (int i = 0; i < rowCells.size(); i++) {
                                if (i > 0) out.append('\t');
                                out.append(rowCells.get(i));
                            }
                            out.append('\n');
                        }
                    }
                }
                ev = p.next();
            }
        }
        return out.toString().trim();
    }
}
